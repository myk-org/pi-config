// Forked from https://github.com/disler/pi-vs-claude-code (commit b93c3f1)
// We own this code — check upstream periodically for relevant changes.
/**
 * coms — Peer-to-peer messaging between Pi agents via `pi-ws-server`
 *
 * Every agent registers and exchanges envelopes exclusively over `pi-ws-server`
 * (`ws-hub://<sessionId>`). Zero local UDS sockets or disk presence files.
 *
 * Usage: loaded via extensions/coms/index.ts
 */

import type { AgentToolResult, ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth, type Component } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { assertMinPiVersionOnLoad } from "../shared/pi-version.js";
import { applyExtensionDefaults } from "./themeMap.js";
import {
	buildBundledContent, buildComsPeersPayload, ulid, hexFg, isValidHex, fallbackColor, comsParseYamlFrontmatter as parseFrontmatter, nowIso, abbreviateModel, findSystemPromptPath, readFrontmatterFromArgv, readTaskSummary, buildInboundContent, renderQueuePart, formatComsResponseText, formatComsResponseType, formatComsResponseBody, formatComsResponseContent, stripComsResponsePrefix, formatComsInboundType, sanitizeComsName, createComsInboundTasks, isWsHubUnavailableError, WsHubHttpAuthError, shouldAnnouncePeerLeft, FALLBACK_PALETTE, type TasksSummary, insertInboundByPriority, shouldAcceptSteer, summarizeBroadcast, selectSenderBundle, isPeerTaskCreator, isPeerCardActive, countUnfinishedComsOriginTasks, type BroadcastTargetResult, resolvePromptOrigin, receivedPromptOrigin, type PromptOrigin, loadPitasks, summarizeTaskList, getComsOriginTask, getComsOriginTasks,
	COMS_INBOUND_CUSTOM_TYPE, COMS_RESPONSE_CUSTOM_TYPE, COMS_PEER_JOINED_CUSTOM_TYPE, COMS_PEER_LEFT_CUSTOM_TYPE, COMS_PEER_STALLED_CUSTOM_TYPE,
	type ComsInboundDetails, type ComsResponseDetails, type ComsPeerEventDetails, type ComsPeerCard,
} from "./coms-shared.js";
import {
	createCompactOneLineComponent,
	createExpandedCustomBox,
	extractMessageText,
	extractSummaryLine,
	formatExpandHint,
	type CompactCustomMessage,
	type CompactMessageRenderOptions,
} from "../shared/compact-message-renderer.js";
import { buildPreviewTooltipContent, wrapHoverPreview } from "../shared/tui-tooltip.js";
import { resolveStorePath } from "../pitasks/task-store.js";
import { openTaskBlockers } from "../pitasks/tasks-view.js";
import { appendHistoryRecord, queryHistoryRecords, truncatePreview, type HistoryRecord } from "./coms-history.js";
import { openListDetailOverlay, OverlayScrollDetail } from "../orchestrator/overlay-dashboard.js";
import { formatRemotePeerBadge, projectProblem, userTargetProblem } from "./coms-peers.js";
import { READ_ONLY_LOCAL_ANNOTATIONS, TOOL_NAMESPACES } from "../shared/tool-namespaces.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { getRemoteHubConfig, getSetting } from "../orchestrator/project-settings.js";
import { resolvePiAgentDir } from "../shared/pi-agent-dir.js";
import { createLogger } from "../shared/logger.js";
import { setLogFilePrefix } from "../shared/file-logger.js";
import {
	createWsHubClient,
	probeWsHubHealth,
	resolveWsHubConnection,
	type WsHubClient,
} from "../shared/ws-hub-client.js";
import {
	ComsRegistry,
	WS_HUB_ENDPOINT_PREFIX,
	extractWsHubSessionId,
	isWsHubEndpoint,
	parseRegistryWorkload,
	resolveComsDir,
	setWsHubSupervisionSession,
	type RegistryEntry,
} from "./coms-registry.js";
import { isPeerBusy, isPeerSandboxed, peerRuntimeIcon } from "./coms-registry-core.js";
import { isUserMessageDuringInbound, computeMixedTurn } from "./mixed-turn.js";
import { buildQueuePreview, clearLocalQueue, type QueueRecoveryItem, type QueueRecoveryPreview } from "./queue-recovery.js";
import { collectWorkload, openBlockers, renderWorkloadPart, toDescribeDetail, type ActiveWorkload, type PeerWorkloadCounts, type WorkloadTask } from "./coms-workload.js";
import {
	DEFAULT_BRIDGE_SESSION_KEY,
	consumeStreamLoopAborted,
	countRunningAsyncAgents,
	hasStreamLoopAborted,
	onMalformedRecoveryAborted,
	onWsHubClientChanged,
	pendingAsyncAgentIds,
	publishHasBusyComsPeers,
	publishedTaskStore,
	publishedWorkloadSources,
	publishedWsHubClient,
	resolveBridgeSessionKey,
	shouldDeferForMalformedRecovery,
	waitForPublishedWsHubClient,
} from "../shared/session-bridge.js";
import { sanitizePeerText, stripOriginMarker } from "./peer-text.js";
import { isLiveExtensionCtx } from "../shared/live-ctx.js";
import {
	TOGGLE_ALL_WIDGETS_EVENT,
	WIDGET_MODE_CHANGED_EVENT,
	formatComsCollapsedHeader,
	formatComsTopBorder,
	getRegisteredWidgetShortcut,
	getWidgetMode,
	type WidgetModeChangedEvent,
} from "../shared/widget-visibility.js";

// ━━ Constants ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

const log = createLogger("coms");
/** #1084: the tell path's own trail (resolve/completion); coms-shared logs parse/build. */
const tellLog = createLogger("coms-tell");
const RECOVERY_PREVIEW_TTL_MS = 5 * 60 * 1000;
const MAX_RECOVERY_PREVIEWS_PER_SESSION = 20;
const KEEPALIVE_INTERVAL_MS = 30_000;

/** Minimal sink interface bridging `pi-ws-server` RPC callbacks into envelope handlers. */
interface RpcSocketLike {
	write(data: string | Buffer): boolean;
	end(data?: string | Buffer | (() => void), cb?: () => void): any;
	destroy(): any;
	unref?(): any;
}
/** #1430: safety TTL for persisted reload-handoff inbound queue files. */
export const RELOAD_QUEUE_TTL_MS = 60_000;
/** #1680: bounded TTL for session-initiated peer spawn wake-up markers (covers cold Podman startup). */
export const PENDING_SPAWN_TTL_MS = 5 * 60 * 1000;
/** #1976: bounded local outbox for offline COMS replies (persisted atomic 0o600 JSONL). */
export const MAX_PENDING_REPLY_OUTBOX_ENTRIES = 50;
export const PENDING_REPLIES_OUTBOX_FILENAME = "coms-pending-replies.jsonl";
export const CONTAINER_PEER_BUSY_MARKER_FILENAME = ".coms-peer-busy";
const OUTBOX_LOCK_STALE_MS = 5_000;
const OUTBOX_LOCK_WAIT_TIMEOUT_MS = 500;

export interface PendingReplyOutboxEntry {
	msg_id: string;
	owner_session?: string;
	sender_endpoint: string;
	sender_session: string;
	sender_name: string;
	project: string;
	envelope: ResponseEnvelope;
	queued_at: string;
}

export function resolvePendingRepliesOutboxPath(agentDir?: string): string {
	const trimmed = typeof agentDir === "string" ? agentDir.trim() : "";
	const dir = trimmed || resolvePiAgentDir();
	return path.join(dir, PENDING_REPLIES_OUTBOX_FILENAME);
}

/** Sync container-local busy marker so a positive remote hub-lease watchdog never kills a busy peer mid-task. */
export function syncContainerBusyMarker(busy: boolean, agentDir?: string): void {
	if (!agentDir && !(process.env.PI_COMS_CONTAINER_NAME || "").trim()) return;
	const dir = (typeof agentDir === "string" && agentDir.trim()) || resolvePiAgentDir();
	const markerPath = path.join(dir, CONTAINER_PEER_BUSY_MARKER_FILENAME);
	try {
		if (busy) {
			fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
			fs.writeFileSync(markerPath, `${process.pid}\n`, { encoding: "utf8", mode: 0o600 });
		} else {
			try {
				fs.unlinkSync(markerPath);
			} catch (err: any) {
				if (err?.code !== "ENOENT") throw err;
			}
		}
	} catch (err: any) {
		log.debug("coms_container_busy_marker_failed", { busy, error: err?.message ?? String(err) });
	}
}

function withOutboxFileLock<T>(targetPath: string, fn: () => T): T {
	const dir = path.dirname(targetPath);
	const lockPath = `${targetPath}.lock`;
	let lockFd: number | null = null;
	const deadline = Date.now() + OUTBOX_LOCK_WAIT_TIMEOUT_MS;
	const waitBuf = new Int32Array(new SharedArrayBuffer(4));

	try {
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	} catch { /* best-effort */ }

	while (lockFd === null) {
		try {
			lockFd = fs.openSync(lockPath, "wx", 0o600);
			try {
				fs.writeSync(lockFd, `${process.pid}\n`);
			} catch { /* ignore */ }
			break;
		} catch (err: any) {
			if (err?.code !== "EEXIST") break;
			try {
				const st = fs.statSync(lockPath);
				if (Date.now() - st.mtimeMs > OUTBOX_LOCK_STALE_MS) {
					try { fs.unlinkSync(lockPath); } catch { /* raced */ }
					continue;
				}
			} catch {
				// Lock disappeared — retry immediately.
				continue;
			}
			if (Date.now() >= deadline) {
				log.warn("coms_pending_replies_lock_timeout", { path: lockPath });
				break;
			}
			try {
				Atomics.wait(waitBuf, 0, 0, 10);
			} catch {
				break;
			}
		}
	}

	try {
		return fn();
	} finally {
		if (lockFd !== null) {
			try { fs.closeSync(lockFd); } catch { /* ignore */ }
			try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
		}
	}
}

export function readPendingRepliesOutbox(outboxPath?: string): PendingReplyOutboxEntry[] {
	const target = outboxPath || resolvePendingRepliesOutboxPath();
	let raw: string;
	try {
		raw = fs.readFileSync(target, "utf8");
	} catch (err: any) {
		if (err?.code === "ENOENT") return [];
		log.warn("coms_pending_replies_read_failed", { path: target, error: err?.message ?? String(err) });
		return [];
	}
	const byId = new Map<string, PendingReplyOutboxEntry>();
	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const parsed = JSON.parse(trimmed);
			if (
				parsed &&
				typeof parsed === "object" &&
				typeof parsed.msg_id === "string" &&
				parsed.msg_id.trim() &&
				typeof parsed.sender_endpoint === "string" &&
				parsed.sender_endpoint.trim() &&
				parsed.envelope &&
				typeof parsed.envelope === "object"
			) {
				const id = parsed.msg_id.trim();
				const ownerSession =
					typeof parsed.owner_session === "string" && parsed.owner_session.trim()
						? parsed.owner_session.trim()
						: typeof (parsed.envelope as any).sender_session === "string" && (parsed.envelope as any).sender_session.trim()
							? String((parsed.envelope as any).sender_session).trim()
							: undefined;
				byId.delete(id);
				byId.set(id, {
					msg_id: id,
					...(ownerSession ? { owner_session: ownerSession } : {}),
					sender_endpoint: parsed.sender_endpoint.trim(),
					sender_session: typeof parsed.sender_session === "string" ? parsed.sender_session : "",
					sender_name: typeof parsed.sender_name === "string" ? parsed.sender_name : "peer",
					project: typeof parsed.project === "string" ? parsed.project : "",
					envelope: parsed.envelope as ResponseEnvelope,
					queued_at: typeof parsed.queued_at === "string" ? parsed.queued_at : nowIso(),
				});
			}
		} catch (err: any) {
			log.warn("coms_pending_replies_corrupt_line", { path: target, error: err?.message ?? String(err) });
		}
	}
	const entries = [...byId.values()];
	return entries.length > MAX_PENDING_REPLY_OUTBOX_ENTRIES
		? entries.slice(-MAX_PENDING_REPLY_OUTBOX_ENTRIES)
		: entries;
}

export function writePendingRepliesOutboxAtomic(
	entries: readonly PendingReplyOutboxEntry[],
	outboxPath?: string,
): boolean {
	const target = outboxPath || resolvePendingRepliesOutboxPath();
	const bounded =
		entries.length > MAX_PENDING_REPLY_OUTBOX_ENTRIES
			? entries.slice(-MAX_PENDING_REPLY_OUTBOX_ENTRIES)
			: [...entries];
	if (bounded.length === 0) {
		try {
			fs.unlinkSync(target);
		} catch (err: any) {
			if (err?.code !== "ENOENT") {
				log.warn("coms_pending_replies_unlink_failed", { path: target, error: err?.message ?? String(err) });
				return false;
			}
		}
		return true;
	}
	const dir = path.dirname(target);
	const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
	const body = `${bounded.map((e) => JSON.stringify(e)).join("\n")}\n`;
	try {
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		fs.writeFileSync(tmp, body, { encoding: "utf8", mode: 0o600 });
		if (process.platform !== "win32") {
			fs.chmodSync(tmp, 0o600);
		}
		fs.renameSync(tmp, target);
		return true;
	} catch (err: any) {
		try { fs.unlinkSync(tmp); } catch { /* best-effort */ }
		log.warn("coms_pending_replies_write_failed", { path: target, error: err?.message ?? String(err) });
		return false;
	}
}

export function enqueuePendingReplyOutbox(
	entry: PendingReplyOutboxEntry,
	outboxPath?: string,
	opts?: { onEvicted?: (evicted: PendingReplyOutboxEntry[]) => void },
): boolean {
	const target = outboxPath || resolvePendingRepliesOutboxPath();
	return withOutboxFileLock(target, () => {
		const normalized: PendingReplyOutboxEntry = {
			...entry,
			...(entry.owner_session
				? { owner_session: entry.owner_session }
				: entry.envelope?.sender_session
					? { owner_session: entry.envelope.sender_session }
					: {}),
		};
		const existing = readPendingRepliesOutbox(target).filter((item) => item.msg_id !== normalized.msg_id);
		existing.push(normalized);
		let evicted: PendingReplyOutboxEntry[] = [];
		let bounded = existing;
		if (existing.length > MAX_PENDING_REPLY_OUTBOX_ENTRIES) {
			const overflow = existing.length - MAX_PENDING_REPLY_OUTBOX_ENTRIES;
			evicted = existing.slice(0, overflow);
			bounded = existing.slice(overflow);
		}
		const ok = writePendingRepliesOutboxAtomic(bounded, target);
		if (ok) {
			if (evicted.length > 0) {
				log.warn("coms_pending_replies_outbox_evicted", {
					evictedCount: evicted.length,
					evictedMsgIds: evicted.map((e) => e.msg_id),
					maxEntries: MAX_PENDING_REPLY_OUTBOX_ENTRIES,
				});
				try {
					opts?.onEvicted?.(evicted);
				} catch { /* best-effort */ }
			}
			log.info("coms_pending_reply_enqueued", {
				msgId: normalized.msg_id,
				sender: normalized.sender_name,
				project: normalized.project,
				outboxSize: bounded.length,
			});
		}
		return ok;
	});
}

function isReplyAcceptedResult(res: unknown): boolean {
	if (res === undefined || res === null || typeof res !== "object") return true;
	const r = res as Record<string, unknown>;
	if (r.delivered === true || r.queued === true || r.duplicate === true) return true;
	if (r.ok === false) return false;
	return true;
}

const RETRIABLE_REPLY_REJECTION_REASONS = new Set([
	"unknown_target",
	"persist_failed",
	"offline_targets_limit",
	"queue_full",
	"recipient_offline",
	"grace_window_pending",
]);

export function isRetriableReplyRejection(res: unknown): boolean {
	if (!res || typeof res !== "object") return false;
	const r = res as Record<string, unknown>;
	if (r.ok !== false) return false;
	return typeof r.reason === "string" && RETRIABLE_REPLY_REJECTION_REASONS.has(r.reason);
}

function isTransportDisconnectedError(err: unknown): boolean {
	const code = typeof (err as any)?.code === "string" ? String((err as any).code) : "";
	if (code === "not_connected" || code === "connection_closed" || code === "send_failed") return true;
	const msg = err instanceof Error ? err.message : String(err ?? "");
	return /not connected|connection closed|socket closed/i.test(msg);
}

export function isRetriableReplyError(err: unknown): boolean {
	if (isTransportDisconnectedError(err)) return true;
	const code = typeof (err as any)?.code === "string" ? String((err as any).code) : "";
	if (code === "timeout" || code === "peer_offline") return true;
	const msg = err instanceof Error ? err.message : String(err ?? "");
	return /timed out|ECONNREFUSED|ECONNRESET|EPIPE|ETIMEDOUT/i.test(msg);
}

function entryOwnedBySession(entry: PendingReplyOutboxEntry, ownerSessionId?: string): boolean {
	if (!ownerSessionId) return true;
	const entryOwner = entry.owner_session || entry.envelope?.sender_session;
	if (!entryOwner) return Boolean((process.env.PI_COMS_CONTAINER_NAME || "").trim());
	return entryOwner === ownerSessionId;
}

export async function flushPendingRepliesOutboxEntries(opts: {
	outboxPath?: string;
	ownerSessionId?: string;
	sendReply: (entry: PendingReplyOutboxEntry) => Promise<unknown>;
	deliveredIds?: Set<string>;
	onDelivered?: (entry: PendingReplyOutboxEntry, res: unknown) => void;
	onPermanentDrop?: (entry: PendingReplyOutboxEntry, reason: string) => void;
}): Promise<{ attempted: number; delivered: number; dropped: number; remaining: number }> {
	const target = opts.outboxPath || resolvePendingRepliesOutboxPath();
	const allSnapshot = readPendingRepliesOutbox(target);
	const ownedSnapshot = allSnapshot.filter((entry) => entryOwnedBySession(entry, opts.ownerSessionId));
	if (ownedSnapshot.length === 0) {
		return { attempted: 0, delivered: 0, dropped: 0, remaining: allSnapshot.length };
	}

	const removeIds = new Set<string>();
	let attempted = 0;
	let delivered = 0;
	let dropped = 0;

	for (const entry of ownedSnapshot) {
		if (opts.deliveredIds?.has(entry.msg_id)) {
			removeIds.add(entry.msg_id);
			continue;
		}
		attempted++;
		try {
			const res = await opts.sendReply(entry);
			if (isReplyAcceptedResult(res)) {
				removeIds.add(entry.msg_id);
				delivered++;
				if (opts.deliveredIds) {
					opts.deliveredIds.add(entry.msg_id);
					while (opts.deliveredIds.size > 200) {
						const oldest = opts.deliveredIds.values().next().value;
						if (oldest !== undefined) opts.deliveredIds.delete(oldest);
					}
				}
				try {
					opts.onDelivered?.(entry, res);
				} catch { /* best-effort */ }
			} else if (!isRetriableReplyRejection(res)) {
				const reason = typeof (res as any)?.reason === "string" ? (res as any).reason : "permanent_rejection";
				removeIds.add(entry.msg_id);
				dropped++;
				log.warn("coms_pending_reply_dropped_permanent", { msgId: entry.msg_id, reason });
				try {
					opts.onPermanentDrop?.(entry, reason);
				} catch { /* best-effort */ }
			}
		} catch (err) {
			if (isTransportDisconnectedError(err)) {
				break;
			}
			if (!isRetriableReplyError(err)) {
				const reason = err instanceof Error ? err.message : String(err ?? "permanent_error");
				removeIds.add(entry.msg_id);
				dropped++;
				log.warn("coms_pending_reply_dropped_permanent", { msgId: entry.msg_id, reason });
				try {
					opts.onPermanentDrop?.(entry, reason);
				} catch { /* best-effort */ }
			}
		}
	}

	if (removeIds.size === 0) {
		return { attempted, delivered: 0, dropped: 0, remaining: allSnapshot.length };
	}

	// Coordinated read-merge-write under file lock preserves other sessions' entries
	// and any entries enqueued concurrently while async RPCs were in flight.
	const remainingCount = withOutboxFileLock(target, () => {
		const latest = readPendingRepliesOutbox(target);
		const remainingEntries = latest.filter((item) => !removeIds.has(item.msg_id));
		writePendingRepliesOutboxAtomic(remainingEntries, target);
		return remainingEntries.length;
	});
	log.info("coms_pending_replies_flushed", {
		attempted,
		delivered,
		dropped,
		remaining: remainingCount,
	});
	return { attempted, delivered, dropped, remaining: remainingCount };
}


// ━━ Public Runtime Types ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

export type ComsActivationOrigin = "tool" | "slash" | "cli" | "auto";

function normalizeActivationOrigin(origin: unknown): ComsActivationOrigin {
	if (origin === "tool" || origin === "cli" || origin === "auto") return origin;
	return "slash";
}

export interface ComsPeerFlagOverrides {
	cname?: string;
	purpose?: string;
	project?: string;
	color?: string;
	explicit?: boolean;
}

export interface ComsPeerStartOptions {
	flags?: ComsPeerFlagOverrides;
	origin?: ComsActivationOrigin;
	sessionId?: string;
	/** #1430: true when starting as part of a `/reload` cycle (restores persisted inbound queue). */
	reload?: boolean;
	/** Explicit `pi-ws-server` URL override (takes precedence over lockfile discovery). */
	wsHubUrl?: string;
	/** Optional bearer token for `pi-ws-server`. */
	wsHubToken?: string;
}

export interface ComsPeerStopOptions {
	/** Shutdown reason (e.g. `"reload"`, `"quit"`, `"stop"`, `"signal"`, `"reload_failed"`). */
	reason?: string;
	/** Optional project/session hint when discarding a pending reload queue without an active identity. */
	project?: string;
	sessionId?: string;
}

export interface ComsUserSendParams {
	target: string;
	prompt: string;
	project?: string;
	expectedEndpoint?: string;
}

export interface ComsUserSendResult {
	ok: boolean;
	message: string;
}

export interface ComsPeerSelf {
	sessionId: string;
	name: string;
	project: string;
	endpoint: string;
	origin: ComsActivationOrigin;
}

export interface ComsPeerRuntimeOptions {
	/**
	 * When true, P2P tools register with `defaultActive: false` and reject calls while inactive,
	 * and `session_start`/`session_shutdown` are driven explicitly by the caller (e.g. `coms-wrapper.ts`).
	 * Defaults to false (auto-starts on `session_start`, stops on `session_shutdown`).
	 */
	deferred?: boolean;
	/** Message returned when a gated tool executes while inactive. */
	inactiveMessage?: string;
	/** Optional flag lookup override (checked before `pi.getFlag`). */
	getFlag?: (name: string) => unknown;
	/** Override COMS registry root directory (otherwise resolved via `getSetting(cwd, "coms_dir")`). */
	comsDir?: string;
	/** Override session id (otherwise resolved via `globalThis.__piConfigSessionId` or ULID). */
	sessionId?: string;
	/** Allow registration even when `PI_SUBAGENT_CHILD=1` (default: false). */
	allowSubagentChild?: boolean;
	/** Register SIGINT/SIGTERM process handlers while active (default: true). */
	registerSignalHandlers?: boolean;
	/** Override reload-handoff queue TTL in ms (primarily for isolated tests; default 60s). */
	reloadQueueTtlMs?: number;
	/** Override pending spawned-peer wake-up TTL in ms (primarily for isolated tests; default 5m). */
	pendingSpawnTtlMs?: number;
	/** Override debounced stalled-idle peer wake delay in ms (default 60_000ms; configurable for deterministic tests). */
	stalledIdleWakeMs?: number;
	/** Optional hook called when live peer cards/queue change (used by coms-wrapper to own pidash broadcasts). */
	onPeersChanged?: () => void;
	/** Optional hook called when `pi-ws-server` broadcasts a COMS coordination/lifecycle event (slots, waiters, supervision, peer leave/join). */
	onCoordinationEvent?: (event: string, payload: unknown) => void;
	/** Explicit `pi-ws-server` URL override (primarily for integration tests or remote peers). */
	wsHubUrl?: string;
	/** Optional bearer token for `pi-ws-server`. */
	wsHubToken?: string;
	/** Override poll interval (ms) for deferred async-subagent settlement watch (default 250ms; configurable for deterministic tests). */
	asyncDeferPollMs?: number;
	/** Override grace period (ms) after pending async count hits 0 before finalizing without a new turn (default 1500ms). */
	asyncDeferZeroGraceMs?: number;
	/** Override maximum deferral duration (ms) before finalizing an async-deferred inbound (default 90% of coms_timeout_ms). */
	asyncDeferMaxMs?: number;
}

export interface LocalQueueItem {
	id: string;
	msg_id: string;
	sender_name: string;
	prompt: string;
	status: "processing" | "pending";
	receivedAt: number;
}

export interface ComsPeerRuntime {
	start(ctx: ExtensionContext, options?: ComsPeerStartOptions): Promise<ComsPeerSelf | null>;
	stop(options?: ComsPeerStopOptions): Promise<void>;
	getSelf(): ComsPeerSelf | null;
	isActive(): boolean;
	sendAsUser(params: ComsUserSendParams): Promise<ComsUserSendResult>;
	openQueueOverlay(args: string, ctx: any): Promise<void>;
	listLocalInboundQueue(): LocalQueueItem[];
	killLocalInboundQueueItem(msgId: string): Promise<{ killed: true; msg_id: string; sender_name: string } | { killed: false }>;
	getPeerCards(): ReadonlyArray<ComsPeerCard>;
	markPendingSpawnedPeer(project: string, name: string, options?: { instanceId?: string }): symbol;
	clearPendingSpawnedPeer(project: string, name: string, token?: symbol): void;
	markPeerKilled(target: { name?: string; project?: string; sessionId?: string }): void;
	/** Evict confirmed-dead peer cards and trigger departure wakes (#1682). */
	pruneDeadPeerCards(): void;
	/** Active `pi-ws-server` client when COMS transport is running over WS hub, else `null`. */
	getWsHubClient(): WsHubClient | null;
	readonly gatedToolNames: ReadonlySet<string>;
}


// ━━ Types ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

type EnvelopeType = "prompt" | "response" | "ping" | "task_update" | "queue_manage" | "task_manage" | "presence" | "progress" | "describe" | "shutdown";

interface Envelope {
	type: EnvelopeType;
	msg_id: string;
	sender_session: string;
	sender_endpoint: string;
	hops: number;
	timestamp: string;
}

interface PromptEnvelope extends Envelope {
	type: "prompt";
	prompt: string;
	sender_name: string;
	sender_cwd: string;
	conversation_id?: string | null;
	response_schema?: object | null;
	tasks?: Array<{ subject: string; description: string }> | null;
	/** #924 §4: jump the receiver's inbound queue (queued delivery order). */
	priority?: boolean;
	/** #924 §1: inject into the receiver's IN-FLIGHT turn instead of queueing. */
	steer?: boolean;
	/** #1077: who authored this prompt. Only the command layer (`/coms tell`, the peers overlay)
	 *  sets "user"; every tool-driven send leaves it unset, which means "peer". */
	origin?: PromptOrigin;
}

/** A received origin counts only as the exact literal: a forged or malformed value is a peer
 *  message, so an unknown cannot claim human authority. */
function inboundOrigin(env: { origin?: unknown }): PromptOrigin {
	return receivedPromptOrigin(env.origin);
}

interface ResponseEnvelope extends Envelope {
	type: "response";
	response: any;
	error?: string | null;
	queued_msg_ids?: string[];
	your_pending?: Array<{ msg_id: string; preview: string }>;
	sender_name?: string;
	project?: string;
	buffered_offline?: boolean;
	fallback_delivery?: boolean;
	original_target_session?: string;
}

interface PingEnvelope extends Envelope {
	type: "ping";
}

interface TaskUpdateEnvelope extends Envelope {
	type: "task_update";
	task_id: string;
	subject: string;
	status: string;
	sender_name: string;
}

interface QueueManageEnvelope extends Envelope {
	type: "queue_manage";
	action: "inspect" | "delete" | "edit" | "clear" | "prioritize";
	target_msg_id?: string;
	new_content?: string;
	preview_id?: string;
	sender_name: string;
}

interface TaskManageEnvelope extends Envelope {
	type: "task_manage";
	action: "create" | "update" | "delete" | "list" | "get";
	sender_name: string;
	subject?: string;
	description?: string;
	metadata?: Record<string, any>;
	task_id?: string;
	fields?: any;
}

interface PresenceEnvelope extends Envelope {
	type: "presence";
	status: "leaving";
	sender_name: string;
	/** Optional shutdown reason (e.g. `"reload"`) so peers distinguish expected reloads from crashes (#1682). */
	reason?: string;
}

/** #924 §6: mid-turn progress signal from the peer processing our prompt.
 *  msg_id references the ORIGINAL prompt's msg_id — it never fulfills the
 *  pending reply, only annotates it. */
interface ProgressEnvelope extends Envelope {
	type: "progress";
	note: string;
	sender_name: string;
}

interface AgentCard {
	name: string;
	/** Socket of the peer: a card without it cannot be recognised as dead. */
	endpoint?: string;
	purpose: string;
	provider?: string;
	model: string;
	color: string;
	context_used_pct: number;
	queue_depth: number;
	/** #924 §3, #1466: receiver is currently processing a peer inbound or executing an active agent turn. */
	busy: boolean;
	tasks_summary?: { total: number; completed: number; in_progress: number } | null;
	/** #1083: the peer's own active workload. Absent = not reported = `unknown` (never 0). */
	workload?: PeerWorkloadCounts | null;
	/** #1512: rootless Podman container name when peer runs inside a container. */
	container?: string | null;
	/** #1895/#1958: true when peer runs on a remote machine connected via pi-ws-server. */
	remote?: boolean;
	/** #1895/#1958: configured remote machine alias when `remote === true`. */
	machine?: string | null;
}

interface Pong {
	type: "pong";
	msg_id: string;
	agent_card: AgentCard;
}

/** #1083: `/coms list` drilldown request. The reply is `{ type: "describe_reply", detail }`. */
interface DescribeEnvelope extends Envelope {
	type: "describe";
}

/** #1488: graceful in-process RPC peer shutdown request (`cleanShutdown()` + Pi 1.7.0 `ctx.shutdown()`). */
interface ShutdownEnvelope extends Envelope {
	type: "shutdown";
	reason?: string;
	shutdown_token?: string;
}

interface PendingReply {
	resolve?: (value: any) => void;
	reject?: (err: Error) => void;
	timer?: NodeJS.Timeout | null;
	promise?: Promise<{ response?: any; error?: string | null; queued_msg_ids?: string[] }>;
	result?: { response?: any; error?: string | null; queued_msg_ids?: string[] };
	target_session?: string;
	target_name?: string;
	target_project?: string;
	sent_at?: number;
	created_at?: string;
	/** Creation time drives body-free recovery previews. */
	queued_at?: string;
	/** #924 §6: last progress note received from the peer (never resolves the reply). */
	progress?: { note: string; at: string };
	/** Internal RPC reply (e.g. task_manage list): resolves caller directly without chat injection or history. */
	internal?: boolean;
}

/** #951: coms_send tool result details — blocked send or delivered message. */
type ComsSendDetails =
	| { blocked: boolean; reason: string; target: string }
	| { msg_id: string; target: string; target_session: string; hops: number; peer_queue_depth: number; peer_status: string };

/** #951: coms_get tool result details — error, completed reply, or pending progress. */
type ComsGetDetails =
	| { status: "error"; error: string }
	| { status: "complete"; response: unknown; error: string | null; queued_msg_ids: string[] }
	| { status: "pending"; progress: { note: string; at: string } | null };

/** #951: coms_task_delete tool result details — blocked or deleted. */
type ComsTaskDeleteDetails =
	| { blocked: boolean; reason: string }
	| { target: string; task_id: string };

interface InboundContext {
	msg_id: string;
	hops: number;
	sender_endpoint: string;
	sender_session: string;
	sender_name: string;
	sender_cwd: string;
	prompt: string;
	tasks?: Array<{ subject: string; description: string }> | null;
	conversation_id?: string | null;
	response_schema?: object | null;
	queued_at: string;
	fulfilled: boolean;
	/** How many times this inbound was re-injected due to mixed-turn conflict */
	mixedTurnRetries?: number;
	/** How many times this inbound was re-injected after an abort/error before delivery (#1226) */
	undeliveredRetries?: number;
	/** #1429/#1430: monotonic delivery attempt counter so superseded followUp copies are suppressed. */
	injectAttempt?: number;
	/** #1226: true while Pi holds an undelivered followUp copy of this inbound in its queue. */
	followUpQueued?: boolean;
	/** #1226: steers injected as followUp for this inbound that have not yet emitted message_start. */
	pendingSteers?: number;
	/** #924 §4: this inbound was sent with priority (jumps the queue). */
	priority?: boolean;
	/** #924 §1: steers accepted into this inbound's turn so far (cap guard). */
	steerCount?: number;
	/** #1077: the sender's claim of human authorship (literal "user" only). */
	origin?: PromptOrigin;
	/** #924 §6: last progress-signal emission for this inbound (ms epoch). */
	lastProgressAt?: number;
	/** #1986: async job IDs already pending when this inbound was delivered (excluded from deferral). */
	asyncBaselineIds?: Set<string>;
	/** #1986: timestamp when this inbound first deferred for running async subagents (caps total wait). */
	deferredAsyncFirstAt?: number;
}

interface PersistedReloadInbound {
	msg_id: string;
	hops: number;
	sender_endpoint: string;
	sender_session: string;
	sender_name: string;
	sender_cwd: string;
	prompt: string;
	tasks?: Array<{ subject: string; description: string }> | null;
	conversation_id?: string | null;
	response_schema?: object | null;
	queued_at: string;
	priority?: boolean;
	origin?: PromptOrigin;
	injectAttempt?: number;
	wasInjected?: boolean;
}

interface ReloadQueuePayload {
	version: 1;
	session_id: string;
	project: string;
	endpoint: string;
	saved_at_ms: number;
	expires_at_ms: number;
	pid: number;
	items: PersistedReloadInbound[];
}

interface ReloadQueueGuardEntry {
	key: string;
	filePath: string;
	sessionId: string;
	endpoint: string;
	items: PersistedReloadInbound[];
	bindSignals: boolean;
	timer: NodeJS.Timeout | null;
}

interface ReloadQueueGuardRegistry {
	entries: Map<string, ReloadQueueGuardEntry>;
	exitListenersBound: boolean;
	signalListenersBound: boolean;
	signalCleanupInFlight: boolean;
	onBeforeExit: () => void;
	onExit: () => void;
	onSigint: () => void;
	onSigterm: () => void;
}

const RELOAD_QUEUE_GUARDS_SYMBOL = Symbol.for("pi.coms.reloadQueueGuards");

function getReloadQueueGuardRegistry(): ReloadQueueGuardRegistry {
	const g = globalThis as Record<symbol, ReloadQueueGuardRegistry | undefined>;
	let reg = g[RELOAD_QUEUE_GUARDS_SYMBOL];
	if (!reg) {
		const created: ReloadQueueGuardRegistry = {
			entries: new Map(),
			exitListenersBound: false,
			signalListenersBound: false,
			signalCleanupInFlight: false,
			onBeforeExit: () => {
				for (const key of [...created.entries.keys()]) {
					void expireReloadQueueGuard(key, "process_before_exit");
				}
			},
			onSigint: () => { handleReloadGuardSignal("SIGINT"); },
			onSigterm: () => { handleReloadGuardSignal("SIGTERM"); },
			onExit: () => {
				const pending = [...created.entries.values()];
				created.entries.clear();
				unbindReloadExitListenersIfEmpty(created);
				for (const entry of pending) {
					if (entry.timer) {
						try { clearTimeout(entry.timer); } catch { /* ignore */ }
						entry.timer = null;
					}
					try { fs.unlinkSync(entry.filePath); } catch { /* ignore */ }
				}
			},
		};
		const handleReloadGuardSignal = (signal: "SIGINT" | "SIGTERM") => {
			if (created.signalCleanupInFlight) return;
			created.signalCleanupInFlight = true;
			if (created.signalListenersBound) {
				process.off("SIGINT", created.onSigint);
				process.off("SIGTERM", created.onSigterm);
				created.signalListenersBound = false;
			}
			const keys = [...created.entries.keys()];
			let guardTimeout: NodeJS.Timeout | undefined;
			void Promise.race([
				Promise.allSettled(
					keys.map((key) => expireReloadQueueGuard(key, `signal_${signal}`)),
				),
				new Promise<void>((resolve) => {
					guardTimeout = setTimeout(() => {
						log.warn("reload_queue_signal_cleanup_timeout", { signal, count: keys.length });
						resolve();
					}, 750);
					guardTimeout.unref?.();
				}),
			]).finally(() => {
				if (guardTimeout) clearTimeout(guardTimeout);
				created.signalCleanupInFlight = false;
				const externalListeners = process.listeners(signal).filter(
					(fn) => fn !== created.onSigint && fn !== created.onSigterm,
				);
				if (externalListeners.length === 0) {
					if (created.signalListenersBound) {
						process.off("SIGINT", created.onSigint);
						process.off("SIGTERM", created.onSigterm);
						created.signalListenersBound = false;
					}
					try {
						process.kill(process.pid, signal);
					} catch {
						process.exit(signal === "SIGINT" ? 130 : 143);
					}
				}
			});
		};
		g[RELOAD_QUEUE_GUARDS_SYMBOL] = created;
		reg = created;
	}
	return reg;
}

function unbindReloadExitListenersIfEmpty(reg: ReloadQueueGuardRegistry): void {
	if (reg.entries.size === 0 && reg.exitListenersBound) {
		process.off("beforeExit", reg.onBeforeExit);
		process.off("exit", reg.onExit);
		reg.exitListenersBound = false;
	}
	const wantsSignals = [...reg.entries.values()].some((e) => e.bindSignals);
	if (!wantsSignals && reg.signalListenersBound) {
		process.off("SIGINT", reg.onSigint);
		process.off("SIGTERM", reg.onSigterm);
		reg.signalListenersBound = false;
	}
}

function disarmReloadQueueGuard(key: string): void {
	const reg = getReloadQueueGuardRegistry();
	const existing = reg.entries.get(key);
	if (!existing) return;
	if (existing.timer) {
		try { clearTimeout(existing.timer); } catch { /* ignore */ }
		existing.timer = null;
	}
	reg.entries.delete(key);
	unbindReloadExitListenersIfEmpty(reg);
}

function claimReloadQueueFile(filePath: string): ReloadQueuePayload | null {
	const claimPath = `${filePath}.${process.pid}.${ulid()}.claim`;
	try {
		fs.renameSync(filePath, claimPath);
	} catch (err: any) {
		if (err?.code === "ENOENT") return null;
		log.warn("reload_queue_claim_failed", { filePath, error: err?.message ?? String(err) });
		return null;
	}
	try {
		const raw = fs.readFileSync(claimPath, "utf-8");
		const parsed = JSON.parse(raw) as ReloadQueuePayload;
		if (
			!parsed
			|| typeof parsed !== "object"
			|| parsed.version !== 1
			|| typeof parsed.session_id !== "string"
			|| !Array.isArray(parsed.items)
		) {
			log.warn("reload_queue_malformed", { filePath });
			return null;
		}
		return parsed;
	} catch (err: any) {
		log.warn("reload_queue_read_failed", { filePath, error: err?.message ?? String(err) });
		return null;
	} finally {
		try { fs.unlinkSync(claimPath); } catch { /* ignore */ }
	}
}

async function notifyClosedReloadItems(
	sessionId: string,
	endpoint: string,
	items: PersistedReloadInbound[],
	sendClosed?: (ib: PersistedReloadInbound) => Promise<unknown>,
): Promise<void> {
	if (items.length === 0) return;
	let ephemeralClient: WsHubClient | null = null;
	let dispatch = sendClosed;
	if (!dispatch) {
		const target = resolveWsHubConnection();
		if (!target) return;
		ephemeralClient = createWsHubClient({
			url: target.wsPeerUrl,
			token: target.token,
			hello: {
				sessionId,
				project: "reload-cleanup",
				cwd: process.cwd(),
				capabilities: ["coms"],
			},
			reconnect: false,
		});
		const client = ephemeralClient;
		const connected = await new Promise<boolean>((resolve) => {
			let settled = false;
			const done = (ok: boolean) => {
				if (settled) return;
				settled = true;
				clearTimeout(t);
				resolve(ok);
			};
			const t = setTimeout(() => done(false), 500);
			t.unref?.();
			client.onWelcome(() => done(true));
			client.connect();
		});
		if (!connected) {
			try { client.close(); } catch { /* ignore */ }
			return;
		}
		dispatch = (ib) => {
			const targetSessionId = extractWsHubSessionId(ib.sender_endpoint);
			if (!targetSessionId) return Promise.resolve();
			return client.rpc("coms", "reply", {
				type: "response",
				msg_id: ib.msg_id,
				sender_session: sessionId,
				sender_endpoint: endpoint,
				hops: 0,
				timestamp: nowIso(),
				response: null,
				error: "session_closed",
				queued_msg_ids: [],
				targetSessionId,
			}, { targetSessionId, timeoutMs: 500 });
		};
	}
	let notifyTimeout: NodeJS.Timeout | undefined;
	try {
		await Promise.race([
			Promise.allSettled(items.map((ib) =>
				dispatch!(ib).catch((err) => {
					log.debug("reload_queue_notify_closed_failed", {
						msg_id: ib.msg_id,
						sessionId,
						endpoint,
						error: err instanceof Error ? err.message : String(err),
					});
				}),
			)),
			new Promise<void>((resolve) => {
				notifyTimeout = setTimeout(resolve, 500);
				notifyTimeout.unref?.();
			}),
		]);
	} finally {
		if (notifyTimeout) clearTimeout(notifyTimeout);
		if (ephemeralClient) {
			try { ephemeralClient.close(); } catch { /* ignore */ }
		}
	}
}

async function expireReloadQueueGuard(key: string, reason: string): Promise<void> {
	const reg = getReloadQueueGuardRegistry();
	const entry = reg.entries.get(key);
	if (!entry) return;
	disarmReloadQueueGuard(key);
	const payload = claimReloadQueueFile(entry.filePath);
	if (!payload || payload.items.length === 0) return;
	log.warn("reload_queue_expired_cleanup", {
		reason,
		sessionId: payload.session_id,
		count: payload.items.length,
	});
	await notifyClosedReloadItems(payload.session_id, payload.endpoint, payload.items);
}

function persistReloadQueue(
	reg: ComsRegistry,
	project: string,
	sessionId: string,
	endpoint: string,
	items: PersistedReloadInbound[],
	ttlMs: number,
	bindSignals = true,
): string {
	const filePath = reg.reloadQueuePath(project, sessionId);
	const dir = path.dirname(filePath);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const now = Date.now();
	const payload: ReloadQueuePayload = {
		version: 1,
		session_id: sessionId,
		project,
		endpoint,
		saved_at_ms: now,
		expires_at_ms: now + Math.max(1, ttlMs),
		pid: process.pid,
		items,
	};
	const tmpPath = `${filePath}.${process.pid}.${ulid()}.tmp`;
	try {
		fs.writeFileSync(tmpPath, JSON.stringify(payload), { encoding: "utf-8", mode: 0o600 });
		if (process.platform !== "win32") {
			try { fs.chmodSync(tmpPath, 0o600); } catch { /* best-effort */ }
		}
		fs.renameSync(tmpPath, filePath);
	} catch (err) {
		try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
		throw err;
	}

	const guardReg = getReloadQueueGuardRegistry();
	disarmReloadQueueGuard(filePath);
	const timer = setTimeout(() => {
		void expireReloadQueueGuard(filePath, "ttl_expired");
	}, Math.max(1, ttlMs));
	timer.unref?.();
	guardReg.entries.set(filePath, {
		key: filePath,
		filePath,
		sessionId,
		endpoint,
		items: [...items],
		bindSignals,
		timer,
	});
	if (!guardReg.exitListenersBound) {
		process.on("beforeExit", guardReg.onBeforeExit);
		process.on("exit", guardReg.onExit);
		guardReg.exitListenersBound = true;
	}
	if (bindSignals && !guardReg.signalListenersBound) {
		process.on("SIGINT", guardReg.onSigint);
		process.on("SIGTERM", guardReg.onSigterm);
		guardReg.signalListenersBound = true;
	}
	log.info("reload_queue_persisted", {
		sessionId,
		project,
		count: items.length,
		ttlMs,
		filePath,
	});
	return filePath;
}

async function discardReloadQueue(
	reg: ComsRegistry,
	project: string,
	sessionId: string,
	reason: string,
	sendClosed?: (ib: PersistedReloadInbound) => Promise<unknown>,
): Promise<void> {
	let filePath: string;
	try {
		filePath = reg.reloadQueuePath(project, sessionId);
	} catch {
		return;
	}
	disarmReloadQueueGuard(filePath);
	const payload = claimReloadQueueFile(filePath);
	if (!payload) return;
	log.info("reload_queue_discarded", {
		reason,
		sessionId: payload.session_id,
		project,
		count: payload.items.length,
	});
	await notifyClosedReloadItems(payload.session_id, payload.endpoint, payload.items, sendClosed);
}

// ━━ CLI flag shape (read via pi.registerFlag/pi.getFlag) ━━━━━━━━━━━━━━━━━━━

interface CliFlags {
	name?: string;
	purpose?: string;
	project?: string;
	color?: string;
	explicit?: boolean;
}

export const PENDING_REPLY_CLEANUP_DELAY_MS = 60_000;

const HEADLESS_PEER_ASK_USER_GUIDANCE =
	"Headless COMS peer: `ask_user` is blocked/unavailable because no interactive TUI is attached. " +
	"Never call `ask_user` — whenever you need user input, decisions, clarifications, or approvals, " +
	"ask the main LLM / requesting peer via `coms_send` (or in your reply to an inbound coms message).";

function isHeadlessOrSupervisedPeer(peerCtx?: ExtensionContext | null): boolean {
	if (process.env.PI_COMS_SUPERVISED_PEER === "1") return true;
	if (!peerCtx || !isLiveExtensionCtx(peerCtx)) return false;
	if (!peerCtx.hasUI) return true;
	if (peerCtx.mode !== undefined && peerCtx.mode !== "tui") return true;
	return false;
}

/** Constant-time capability token check for supervised RPC shutdown envelopes (#1488). */
export function isAuthorizedShutdownToken(provided: unknown, expected: string | undefined): boolean {
	if (typeof provided !== "string" || !provided || typeof expected !== "string" || !expected) {
		return false;
	}
	const a = Buffer.from(provided, "utf-8");
	const b = Buffer.from(expected, "utf-8");
	if (a.length !== b.length) return false;
	return crypto.timingSafeEqual(a, b);
}

/** True only for supervised headless COMS RPC peers eligible for in-process `ctx.shutdown()` (#1488). */
export function isSupervisedRpcShutdownCtx(
	ctx: unknown,
	env: NodeJS.ProcessEnv = process.env,
): ctx is { mode: "rpc"; shutdown: () => void; isIdle?: () => boolean } {
	return (
		env.PI_COMS_SUPERVISED_PEER === "1" &&
		Boolean(ctx) &&
		typeof ctx === "object" &&
		(ctx as { mode?: unknown }).mode === "rpc" &&
		typeof (ctx as { shutdown?: unknown }).shutdown === "function"
	);
}

// ━━ Compact TUI Message Renderers (#1454) ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

export function renderComsPeerJoinedMessage(
	message: CompactCustomMessage<ComsPeerEventDetails>,
	options: CompactMessageRenderOptions,
	theme: Theme,
): Component {
	const body = extractMessageText(message.content);
	if (options.expanded) {
		return createExpandedCustomBox(COMS_PEER_JOINED_CUSTOM_TYPE, body, options.outputPad, theme);
	}
	const details = message.details && typeof message.details === "object"
		? (message.details as Partial<ComsPeerEventDetails>)
		: undefined;
	const rawPeer = details?.peer || body.match(/Peer joined:\s*([^\s(\[]+)/)?.[1] || "peer";
	const peer = sanitizeComsName(rawPeer);
	const prefix = `${theme.fg("accent", "📡")} ${theme.fg("success", "+")} ${theme.bold(peer)} ${theme.fg("dim", "joined")}`;
	const compact = createCompactOneLineComponent({ prefix, outputPad: options.outputPad });
	return wrapHoverPreview(compact, {
		triggerId: `msg:coms-peer-joined:${peer}`,
		expanded: false,
		pinOnClick: true,
		maxLines: 12,
		theme,
		getPreview: () => buildPreviewTooltipContent(`Peer joined: ${peer}`, body, { maxLines: 12, footerHint: "ctrl+o to expand" }),
	});
}

export function renderComsPeerLeftMessage(
	message: CompactCustomMessage<ComsPeerEventDetails>,
	options: CompactMessageRenderOptions,
	theme: Theme,
): Component {
	const body = extractMessageText(message.content);
	if (options.expanded) {
		return createExpandedCustomBox(COMS_PEER_LEFT_CUSTOM_TYPE, body, options.outputPad, theme);
	}
	const details = message.details && typeof message.details === "object"
		? (message.details as Partial<ComsPeerEventDetails>)
		: undefined;
	const rawPeer = details?.peer || body.match(/Peer left:\s*([^\s\[]+)/)?.[1] || "peer";
	const peer = sanitizeComsName(rawPeer);
	const prefix = `${theme.fg("dim", "📡")} ${theme.fg("warning", "-")} ${theme.fg("muted", peer)} ${theme.fg("dim", "left")}`;
	const compact = createCompactOneLineComponent({ prefix, outputPad: options.outputPad });
	return wrapHoverPreview(compact, {
		triggerId: `msg:coms-peer-left:${peer}`,
		expanded: false,
		pinOnClick: true,
		maxLines: 12,
		theme,
		getPreview: () => buildPreviewTooltipContent(`Peer left: ${peer}`, body, { maxLines: 12, footerHint: "ctrl+o to expand" }),
	});
}

export function renderComsResponseMessage(
	message: CompactCustomMessage<ComsResponseDetails>,
	options: CompactMessageRenderOptions,
	theme: Theme,
): Component {
	const body = stripComsResponsePrefix(extractMessageText(message.content));
	const details = message.details && typeof message.details === "object"
		? (message.details as Partial<ComsResponseDetails>)
		: undefined;
	const queued = Array.isArray(details?.queuedMsgIds)
		? details.queuedMsgIds
		: (Array.isArray(details?.queued_msg_ids) ? details.queued_msg_ids : []);
	const sender = sanitizeComsName(details?.sender || details?.target_name || "peer");
	const header = details?.header || formatComsResponseType(sender, details?.target, queued);
	if (options.expanded) {
		return createExpandedCustomBox(header, body, options.outputPad, theme);
	}
	const isError = typeof details?.error === "string" && details.error.trim().length > 0;
	const summaryLine = typeof details?.summaryLine === "string" && details.summaryLine.trim().length > 0
		? extractSummaryLine(details.summaryLine)
		: extractSummaryLine(body);
	const icon = theme.fg(isError ? "error" : "accent", "📡");
	const arrow = theme.fg(isError ? "error" : "success", "←");
	const queueBadge = queued.length > 0 ? theme.fg("warning", ` (+${queued.length})`) : "";
	const prefix = `${icon} ${arrow} ${theme.bold(sender)}${queueBadge}`;
	const summary = summaryLine ? theme.fg(isError ? "error" : "muted", summaryLine) : "";
	const hint = formatExpandHint(options, theme);
	const compact = createCompactOneLineComponent({
		prefix,
		summary,
		separator: theme.fg("dim", ": "),
		hint,
		outputPad: options.outputPad,
	});
	return wrapHoverPreview(compact, {
		triggerId: `msg:coms-response:${details?.msg_id || sender}`,
		expanded: false,
		pinOnClick: true,
		maxLines: 14,
		theme,
		getPreview: () => buildPreviewTooltipContent(header, body, { maxLines: 14, footerHint: "ctrl+o to expand" }),
	});
}

const BUNDLE_SEPARATOR_LINE_RE = /^---\s*Message\s+\d+\s+of\s+\d+(?:\s+\[[^\]]*\])?\s*---\s*$/gm;

/**
 * Derive a safe single-line collapsed summary for COMS inbound / steer / bundled prompts.
 * - Strips forged human-origin markers on non-user prompts (matching `buildInboundContent`).
 * - Strips `--- Message N of M [id] ---` separators and `[from ...]` tags on FIFO bundles
 *   and prefixes multi-message bundles with `(N msgs) `.
 */
export function extractComsInboundSummaryLine(opts: {
	prompt: string;
	origin?: PromptOrigin;
	bundled?: { content: string; ids: string[]; firstOrigin?: PromptOrigin };
	fallbackContent?: string;
}): string {
	if (opts.bundled) {
		const firstIsUser = opts.bundled.firstOrigin === "user" || opts.origin === "user";
		const safeFirstPrompt = firstIsUser ? opts.prompt : stripOriginMarker(opts.prompt);
		const firstLine = extractSummaryLine(safeFirstPrompt);
		const count = opts.bundled.ids.length;
		const isMixedUserFirst = opts.bundled.firstOrigin === "user" && opts.origin !== "user";
		if (count > 1) {
			const badge = isMixedUserFirst ? `(${count} msgs, USER)` : `(${count} msgs)`;
			return firstLine ? `${badge} ${firstLine}` : badge;
		}
		return isMixedUserFirst && firstLine ? `(USER) ${firstLine}` : firstLine;
	}
	const safePrompt = opts.origin === "user" ? opts.prompt : stripOriginMarker(opts.prompt);
	const fromPrompt = extractSummaryLine(safePrompt);
	if (fromPrompt) return fromPrompt;
	if (!opts.fallbackContent) return "";
	const cleanedFallback = opts.fallbackContent
		.replace(/^\[from [^\]]+\]\s*/, "")
		.replace(/\n\nReply to me via coms_send\([^)]*\)/g, "");
	return extractSummaryLine(opts.origin === "user" ? cleanedFallback : stripOriginMarker(cleanedFallback));
}

export function renderComsInboundMessage(
	message: CompactCustomMessage<ComsInboundDetails>,
	options: CompactMessageRenderOptions,
	theme: Theme,
): Component {
	const body = extractMessageText(message.content);
	const details = message.details && typeof message.details === "object"
		? (message.details as Partial<ComsInboundDetails>)
		: undefined;
	const parsedSender = body.match(/^\[from (?:USER \(a human\), via )?([^\s@\]]+)/)?.[1];
	const sender = sanitizeComsName(details?.sender || parsedSender || "peer");
	const header = details?.header || COMS_INBOUND_CUSTOM_TYPE;
	if (options.expanded) {
		return createExpandedCustomBox(header, body, options.outputPad, theme);
	}
	const isUser = details?.origin === "user";
	const summaryIsUser = isUser || details?.summaryOrigin === "user";
	const isMixedUserFirst = !isUser && details?.summaryOrigin === "user";
	const strippedBody = body
		.replace(/^\[from [^\]]+\]\s*/, "")
		.replace(/^\[BUNDLED:[^\]]*\]\s*/m, "")
		.replace(BUNDLE_SEPARATOR_LINE_RE, "")
		.replace(/^\[from [^\]]+\]\s*/gm, "")
		.replace(/\n\nReply to me via coms_send\([^)]*\)/g, "");
	let summaryLine = typeof details?.summaryLine === "string" && details.summaryLine.trim().length > 0
		? extractSummaryLine(summaryIsUser ? details.summaryLine : stripOriginMarker(details.summaryLine))
		: extractSummaryLine(summaryIsUser ? strippedBody : stripOriginMarker(strippedBody));
	const bundledCount = Array.isArray(details?.bundled_msg_ids) ? details.bundled_msg_ids.length : 0;
	if (bundledCount > 1 && !summaryLine.startsWith(`(${bundledCount} msgs`)) {
		const badge = isMixedUserFirst ? `(${bundledCount} msgs, USER)` : `(${bundledCount} msgs)`;
		summaryLine = summaryLine ? `${badge} ${summaryLine}` : badge;
	} else if (bundledCount <= 1 && isMixedUserFirst && !summaryLine.startsWith("(USER)")) {
		summaryLine = summaryLine ? `(USER) ${summaryLine}` : "(USER)";
	}
	const tags: string[] = [];
	if (isUser) tags.push(theme.fg("warning", "USER"));
	if (details?.steer) tags.push(theme.fg("warning", "steer"));
	const tagSuffix = tags.length > 0 ? ` (${tags.join(", ")})` : "";
	const prefix = `${theme.fg("accent", "📡")} ${theme.fg("accent", "←")} ${theme.bold(sender)}${tagSuffix}`;
	const summary = summaryLine ? theme.fg("muted", summaryLine) : "";
	const hint = formatExpandHint(options, theme);
	const compact = createCompactOneLineComponent({
		prefix,
		summary,
		separator: theme.fg("dim", ": "),
		hint,
		outputPad: options.outputPad,
	});
	return wrapHoverPreview(compact, {
		triggerId: `msg:coms-inbound:${details?.msg_id || sender}`,
		expanded: false,
		pinOnClick: true,
		maxLines: 14,
		theme,
		getPreview: () => buildPreviewTooltipContent(header, body, { maxLines: 14, footerHint: "ctrl+o to expand" }),
	});
}

export function registerComsMessageRenderers(pi: ExtensionAPI): void {
	pi.registerMessageRenderer<ComsPeerEventDetails>(COMS_PEER_JOINED_CUSTOM_TYPE, renderComsPeerJoinedMessage);
	pi.registerMessageRenderer<ComsPeerEventDetails>(COMS_PEER_LEFT_CUSTOM_TYPE, renderComsPeerLeftMessage);
	pi.registerMessageRenderer<ComsResponseDetails>(COMS_RESPONSE_CUSTOM_TYPE, renderComsResponseMessage);
	pi.registerMessageRenderer<ComsInboundDetails>(COMS_INBOUND_CUSTOM_TYPE, renderComsInboundMessage);
	log.debug("registered_coms_message_renderers", {
		types: [
			COMS_PEER_JOINED_CUSTOM_TYPE,
			COMS_PEER_LEFT_CUSTOM_TYPE,
			COMS_RESPONSE_CUSTOM_TYPE,
			COMS_INBOUND_CUSTOM_TYPE,
		],
	});
}

// ━━ Instantiable Peer Runtime & Default Export ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

export function createComsPeerRuntime(
	pi: ExtensionAPI,
	options: ComsPeerRuntimeOptions = {},
): ComsPeerRuntime {
	const gatedToolNames = new Set<string>();
	if (process.env.PI_SUBAGENT_CHILD === "1" && !options.allowSubagentChild) {
		return {
			start: async () => null,
			stop: async () => {},
			getSelf: () => null,
			isActive: () => false,
			sendAsUser: async () => ({ ok: false, message: "coms is disabled in subagent child sessions." }),
			openQueueOverlay: async (_args: string, ctx: any) => {
				try { ctx?.ui?.notify?.("📡 coms not active — no queue. Activate coms with coms_start first.", "info"); } catch { /* ignore */ }
			},
			listLocalInboundQueue: () => [],
			killLocalInboundQueueItem: async () => ({ killed: false }),
			getPeerCards: () => [],
			markPendingSpawnedPeer: () => Symbol("noop-spawn"),
			clearPendingSpawnedPeer: () => {},
			markPeerKilled: () => {},
			pruneDeadPeerCards: () => {},
			getWsHubClient: () => null,
			gatedToolNames,
		};
	}
	const deferred = options.deferred === true;
	const inactiveMessage = options.inactiveMessage ?? "⚠️ coms not active. Call `coms_start` first.";
	const registerSignalHandlers = options.registerSignalHandlers !== false;

	// Per-instance runtime configuration & registry (zero module-level mutable globals).
	let runtimeCwd = process.cwd();
	let registry = new ComsRegistry(options.comsDir || resolveComsDir(runtimeCwd));
	let maxHops = 5;
	let timeoutMs = 1_800_000;
	let signalsBound = false;

	registerComsMessageRenderers(pi);

	// ━━ Register identity CLI flags so pi's parser accepts them. ━━━━━━━━━
	// Without these, pi 0.73+ rejects the invocation with "Unknown options:
	// --name, --project, ..." before this extension's hooks ever fire.
	// Agent name flag for coms peer identity.
	pi.registerFlag("cname", {
		description: "Override coms agent name (otherwise from frontmatter or auto-generated). Distinct from pi's own --name, which the harness owns and resumes.",
		type: "string",
		default: undefined,
	});
	pi.registerFlag("purpose", {
		description: "Override agent purpose (otherwise from frontmatter description)",
		type: "string",
		default: undefined,
	});
	pi.registerFlag("project", {
		description: "Project namespace for peer discovery",
		type: "string",
		default: "default",
	});
	pi.registerFlag("color", {
		description: "Hex color #RRGGBB (otherwise from frontmatter or palette fallback)",
		type: "string",
		default: undefined,
	});
	pi.registerFlag("explicit", {
		description: "Hide this agent from auto-discovery; only addressable by exact name",
		type: "boolean",
		default: false,
	});

	function readEffectiveCliFlags(startFlags?: ComsPeerFlagOverrides): CliFlags {
		const pick = (key: keyof ComsPeerFlagOverrides): unknown => {
			if (startFlags && startFlags[key] !== undefined) return startFlags[key];
			if (options.getFlag) {
				const fromOpt = options.getFlag(key);
				if (fromOpt !== undefined) return fromOpt;
			}
			return pi.getFlag(key);
		};
		const name = pick("cname") as string | undefined;
		const purpose = pick("purpose") as string | undefined;
		const project = pick("project") as string | undefined;
		const color = pick("color") as string | undefined;
		const explicit = pick("explicit") as boolean | undefined;
		return {
			name: name && name.length > 0 ? name : undefined,
			purpose: purpose && purpose.length > 0 ? purpose : undefined,
			project: project && project.length > 0 ? project : undefined,
			color: color && color.length > 0 ? color : undefined,
			explicit: explicit === true,
		};
	}

	const registerPeerTool: ExtensionAPI["registerTool"] = (tool) => {
		if (typeof tool?.name === "string" && tool.name) {
			gatedToolNames.add(tool.name);
		}
		const enriched = {
			...tool,
			exposure: tool.exposure ?? ("codemode" as const),
			namespace: tool.namespace ?? TOOL_NAMESPACES.coms,
		};
		if (!deferred) {
			pi.registerTool(enriched);
			return;
		}
		const origExecute = enriched.execute;
		pi.registerTool({
			...enriched,
			defaultActive: false,
			execute: async (callId, params, signal, onUpdate, ctx) => {
				if (!identity) {
					return {
						content: [{ type: "text" as const, text: inactiveMessage }],
						details: {} as any,
					};
				}
				return origExecute(callId, params, signal, onUpdate, ctx);
			},
		});
	};

	// State containers — shared across all hooks for this extension instance.
	let identity: {
		coms_session_id: string;
		name: string;
		purpose: string;
		color: string;
		project: string;
		explicit: boolean;
		cwd: string;
		provider?: string;
		model: string;
		endpoint: string;
		origin?: string | null;
		pi_session_id: string;
		task_store_path: string | null;
	} | null = null;
	const initialPiTasks = process.env.PI_TASKS;
	const initialTaskScope: "session" | "project" = process.env.PI_TASK_SCOPE === "project" ? "project" : "session";
	const peerCards: Map<string, AgentCard & { staleCount: number }> = new Map();
	let welcomeShown = false;
	const knownPeerSessions: Map<string, string> = new Map(); // session_id → name
	/** #1933: peer `pi_session_id` & cached `pi-ws-server` task snapshots (zero local-disk fallback). */
	const peerPiSessionIds = new Map<string, string>();
	const peerTaskSnapshots = new Map<string, Array<Record<string, any>>>();
	const peerTaskEventSeq = new Map<string, number>();
	/** Delegated task count tracked until the peer's first authoritative `pi-ws-server` snapshot arrives (#1933). */
	const delegatedPendingTasks = new Map<string, number>();
	const peerTaskRefreshInFlight = new Map<string, Promise<Array<Record<string, any>> | null>>();
	/** #1682: per-peer debounced stalled-idle wake state (one-shot per idle episode). */
	interface PeerIdleWakeState {
		timer: NodeJS.Timeout | null;
		wokeThisIdleEpisode: boolean;
		wasActive: boolean;
		/** Timestamp of last COMS message received while peer was still marked active (covers reply-before-idle race). */
		lastReplyAt: number;
	}
	const DEFAULT_STALLED_IDLE_WAKE_MS = 60_000;
	const EXPLICIT_KILL_NAME_TTL_MS = 60_000;
	const stalledIdleWakeMs =
		typeof options.stalledIdleWakeMs === "number" &&
		Number.isFinite(options.stalledIdleWakeMs) &&
		options.stalledIdleWakeMs >= 0
			? options.stalledIdleWakeMs
			: DEFAULT_STALLED_IDLE_WAKE_MS;
	const recentReplyGraceMs = Math.min(5_000, Math.max(100, stalledIdleWakeMs));
	const peerIdleWakeStates = new Map<string, PeerIdleWakeState>();
	const explicitlyKilledSessions = new Set<string>();
	const explicitlyKilledNames = new Map<string, number>();
	let unregisterHasBusyComsPeers: (() => void) | null = null;
	let busyPeersBridgeSessionKey: string = DEFAULT_BRIDGE_SESSION_KEY;
	const pendingReplies: Map<string, PendingReply> = new Map();
	/** Track pending (unresponded) outbound msg_ids per target name. */
	const pendingOutbound: Map<string, Set<string>> = new Map();
	const inboundQueue: Map<string, InboundContext> = new Map();
	/** Bounded recipient-side msg_id dedup across reconnect flushes after delivery timeouts (#1891). */
	const MAX_SEEN_INBOUND_MSG_IDS = 2_000;
	const seenInboundMsgIds: Map<string, { at: number; steered?: boolean }> = new Map();
	function rememberSeenInboundMsgId(msgId: string, steered = false): void {
		if (!msgId) return;
		seenInboundMsgIds.delete(msgId);
		seenInboundMsgIds.set(msgId, { at: Date.now(), ...(steered ? { steered: true } : {}) });
		while (seenInboundMsgIds.size > MAX_SEEN_INBOUND_MSG_IDS) {
			const oldest = seenInboundMsgIds.keys().next().value;
			if (oldest === undefined) break;
			seenInboundMsgIds.delete(oldest);
		}
	}
	/** Destructive recovery is valid only after an explicit, short-lived inspect preview. */
	const queueRecoveryPreviews = new Map<string, { targetSession: string; itemIds: string[]; expiresAt: number }>();
	/** #1680: peers spawned by THIS session awaiting their first join notification (keyed by `project::name`). */
	interface PendingSpawnEntry {
		expiresAt: number;
		token: symbol;
		instanceId?: string;
	}
	const pendingSpawnedPeers = new Map<string, PendingSpawnEntry[]>();
	const pendingSpawnTtlMs =
		typeof options.pendingSpawnTtlMs === "number" && Number.isFinite(options.pendingSpawnTtlMs) && options.pendingSpawnTtlMs >= 0
			? options.pendingSpawnTtlMs
			: PENDING_SPAWN_TTL_MS;

	function pendingSpawnKey(proj: string, peerName: string): string | null {
		if (typeof proj !== "string" || typeof peerName !== "string") return null;
		const cleanName = peerName.trim();
		if (!cleanName) return null;
		return `${proj.trim() || "default"}::${cleanName}`;
	}

	function hasPendingSpawnsForProject(proj: string): boolean {
		const prefix = `${proj}::`;
		for (const [key, list] of pendingSpawnedPeers) {
			if (key.startsWith(prefix) && list.length > 0) return true;
		}
		return false;
	}

	function pruneExpiredPendingSpawns(now = Date.now()): void {
		for (const [key, list] of pendingSpawnedPeers) {
			const remaining = list.filter((entry) => entry.expiresAt > now);
			if (remaining.length === 0) pendingSpawnedPeers.delete(key);
			else if (remaining.length !== list.length) pendingSpawnedPeers.set(key, remaining);
		}
	}

	function emitPeerJoinedNotification(
		entry: RegistryEntry,
		peerProject: string,
		wakeSpawner: boolean,
		crossProject = false,
	): void {
		const content = `📡 Peer joined: ${entry.name} (${entry.model})${entry.purpose ? ` — ${entry.purpose}` : ""} [${new Date().toISOString()}]`;
		const msg = {
			customType: COMS_PEER_JOINED_CUSTOM_TYPE,
			content,
			display: true,
			details: {
				peer: entry.name,
				model: entry.model,
				...(entry.purpose ? { purpose: entry.purpose } : {}),
			},
		};
		try {
			if (wakeSpawner) {
				log.info("peer_joined_wake_spawner", {
					peer: entry.name,
					project: peerProject,
					sessionId: entry.coms_session_id,
					...(crossProject ? { crossProject: true } : {}),
				});
				sendTurnMessage(msg, "(empty message)");
			} else {
				pi.sendMessage(msg, { triggerTurn: false });
			}
		} catch {}
		try { pi.events.emit("pidash:coms-peer-event", { customType: COMS_PEER_JOINED_CUSTOM_TYPE, content }); } catch {}
	}

	function consumePendingSpawnedPeer(proj: string, peerName: string, entryInstanceId?: string | null): boolean {
		const cleanProject = proj.trim() || "default";
		const key = pendingSpawnKey(cleanProject, peerName);
		if (!key) return false;
		const now = Date.now();
		pruneExpiredPendingSpawns(now);
		const list = pendingSpawnedPeers.get(key);
		if (!list || list.length === 0) return false;
		const cleanEntryInstanceId = typeof entryInstanceId === "string" && entryInstanceId.trim()
			? entryInstanceId.trim()
			: undefined;
		let matchIdx = -1;
		if (cleanEntryInstanceId) {
			matchIdx = list.findIndex((entry) => entry.instanceId === cleanEntryInstanceId);
		}
		if (matchIdx === -1) {
			matchIdx = list.findIndex((entry) => entry.instanceId === undefined);
		}
		if (matchIdx === -1) return false;
		list.splice(matchIdx, 1);
		if (list.length === 0) pendingSpawnedPeers.delete(key);
		return true;
	}

	function checkExistingCrossProjectSpawns(proj: string): void {
		if (!identity || shuttingDown || !hasPendingSpawnsForProject(proj)) return;
		void listWsHubPeers(proj).then((entries) => {
			if (!identity || shuttingDown) return;
			for (const entry of entries) {
				if (!entry || !entry.coms_session_id || !entry.name) continue;
				if (entry.coms_session_id === identity.coms_session_id) continue;
				if (consumePendingSpawnedPeer(proj, entry.name, entry.instance_id)) {
					emitPeerJoinedNotification(entry, proj, true, true);
				}
			}
		}).catch(() => { /* best-effort */ });
	}

	function syncPendingCrossProjectSpawns(ownProj: string): void {
		pruneExpiredPendingSpawns();
		const otherProjects = new Set<string>();
		for (const [key, list] of pendingSpawnedPeers) {
			if (list.length === 0) continue;
			const sepIdx = key.indexOf("::");
			if (sepIdx <= 0) continue;
			const proj = key.slice(0, sepIdx);
			if (proj !== ownProj) otherProjects.add(proj);
		}
		for (const proj of otherProjects) {
			checkExistingCrossProjectSpawns(proj);
		}
	}

	function markPendingSpawnedPeer(proj: string, peerName: string, markOpts?: { instanceId?: string }): symbol {
		const token = Symbol(`spawn:${proj}::${peerName}`);
		const cleanProject = proj.trim() || "default";
		const key = pendingSpawnKey(cleanProject, peerName);
		if (!key) return token;
		const cleanInstanceId = typeof markOpts?.instanceId === "string" && markOpts.instanceId.trim()
			? markOpts.instanceId.trim()
			: undefined;
		const now = Date.now();
		pruneExpiredPendingSpawns(now);
		const list = pendingSpawnedPeers.get(key) ?? [];
		list.push({
			expiresAt: now + pendingSpawnTtlMs,
			token,
			...(cleanInstanceId ? { instanceId: cleanInstanceId } : {}),
		});
		pendingSpawnedPeers.set(key, list);
		log.debug("pending_spawn_marked", {
			project: cleanProject,
			peer: peerName.trim(),
			ttlMs: pendingSpawnTtlMs,
			hasInstanceId: Boolean(cleanInstanceId),
		});
		if (identity && !shuttingDown && cleanProject !== identity.project) {
			checkExistingCrossProjectSpawns(cleanProject);
		}
		return token;
	}

	function clearPendingSpawnedPeer(proj: string, peerName: string, token?: symbol): void {
		const cleanProject = proj.trim() || "default";
		const key = pendingSpawnKey(cleanProject, peerName);
		if (!key) return;
		const list = pendingSpawnedPeers.get(key);
		if (!list || list.length === 0) return;
		if (token === undefined) {
			pendingSpawnedPeers.delete(key);
		} else {
			const remaining = list.filter((entry) => entry.token !== token);
			if (remaining.length === list.length) return;
			if (remaining.length === 0) pendingSpawnedPeers.delete(key);
			else pendingSpawnedPeers.set(key, remaining);
		}
		log.debug("pending_spawn_cleared", { project: cleanProject, peer: peerName.trim() });
	}

	function pruneQueueRecoveryPreviews(now = Date.now()): void {
		let removed = 0;
		for (const [previewId, preview] of queueRecoveryPreviews) {
			if (preview.expiresAt <= now) {
				queueRecoveryPreviews.delete(previewId);
				removed++;
			}
		}
		if (removed) log.debug("recovery_previews_pruned", { removed, remaining: queueRecoveryPreviews.size });
	}

	function retainQueueRecoveryPreview(previewId: string, targetSession: string, itemIds: string[]): void {
		pruneQueueRecoveryPreviews();
		const sessionPreviews = [...queueRecoveryPreviews.entries()].filter(([, preview]) => preview.targetSession === targetSession);
		for (const [expiredId] of sessionPreviews.slice(0, Math.max(0, sessionPreviews.length - MAX_RECOVERY_PREVIEWS_PER_SESSION + 1))) queueRecoveryPreviews.delete(expiredId);
		queueRecoveryPreviews.set(previewId, { targetSession, itemIds, expiresAt: Date.now() + RECOVERY_PREVIEW_TTL_MS });
		log.debug("recovery_preview_retained", { session: targetSession, count: itemIds.length, active: queueRecoveryPreviews.size });
	}
	let wsHubClient: WsHubClient | null = null;
	let wsHubClientOwned = false;
	let wsHubClientChangedUnsubs: Array<() => void> = [];
	let rebindSharedWsHubClient: ((nextClient: WsHubClient | null) => void) | null = null;
	let wsHubRebindRegisterPromise: Promise<void> | null = null;
	let wsHubRebindGeneration = 0;
	let outboxFlushInFlight: Promise<void> | null = null;
	const deliveredOutboxMsgIds = new Set<string>();
	const receivedReplyMsgIds = new Set<string>();

	/** Sync shared `wsHubClient` with `session-bridge.ts` if `ws-hub` replaced it. */
	function syncSharedWsHubClient(): WsHubClient | null {
		if (!shuttingDown && wsHubActive && !wsHubClientOwned && rebindSharedWsHubClient) {
			const published = resolveSessionWsHubClient();
			if (published && published !== wsHubClient) {
				rebindSharedWsHubClient(published);
			}
		}
		return wsHubClient;
	}

	function markReceivedReplyMsgId(msgId: string): void {
		if (!msgId) return;
		receivedReplyMsgIds.add(msgId);
		while (receivedReplyMsgIds.size > 500) {
			const oldest = receivedReplyMsgIds.values().next().value;
			if (oldest !== undefined) receivedReplyMsgIds.delete(oldest);
		}
	}

	function flushOutboxIfConnected(): Promise<void> {
		syncSharedWsHubClient();
		if (shuttingDown || !wsHubClient?.isConnected() || !identity) return Promise.resolve();
		if (outboxFlushInFlight) return outboxFlushInFlight;
		const ownSid = identity.coms_session_id;
		const run = flushPendingRepliesOutboxEntries({
			outboxPath: resolvePendingRepliesOutboxPath(),
			ownerSessionId: ownSid,
			deliveredIds: deliveredOutboxMsgIds,
			sendReply: async (entry) => {
				return await sendEnvelope(entry.sender_endpoint, {
					...entry.envelope,
					sender_name: entry.envelope.sender_name ?? identity?.name,
					project: entry.envelope.project ?? entry.project ?? identity?.project,
					buffered_offline: true,
				});
			},
			onDelivered: (entry, res) => {
				const payloadVal = entry.envelope.response;
				appendComsHistory({
					direction: "response_out",
					msg_id: entry.msg_id,
					peer: entry.sender_name,
					...(entry.project ? { peer_project: entry.project } : {}),
					preview: truncatePreview(typeof payloadVal === "string" ? payloadVal : JSON.stringify(payloadVal ?? "")),
					status: entry.envelope.error
						? `error: ${entry.envelope.error}`
						: (res as any)?.queued
							? "queued_on_hub"
							: "replied_after_reconnect",
					error: entry.envelope.error ?? null,
				});
			},
			onPermanentDrop: (entry, reason) => {
				const payloadVal = entry.envelope.response;
				appendComsHistory({
					direction: "response_out",
					msg_id: entry.msg_id,
					peer: entry.sender_name,
					...(entry.project ? { peer_project: entry.project } : {}),
					preview: truncatePreview(typeof payloadVal === "string" ? payloadVal : JSON.stringify(payloadVal ?? "")),
					status: `error: ${reason}`,
					error: reason,
				});
			},
		})
			.then(() => undefined)
			.catch((err) => {
				log.warn("coms_pending_replies_flush_failed", {
					error: err instanceof Error ? err.message : String(err),
				});
			})
			.finally(() => {
				if (outboxFlushInFlight === run) outboxFlushInFlight = null;
			});
		outboxFlushInFlight = run;
		return run;
	}
	let wsHubActive = false;
	let wsHubRpcUnsubs: Array<() => void> = [];
	let wsHubWelcomeOff: (() => void) | null = null;
	let wsHubPeerEventOff: (() => void) | null = null;
	let keepaliveTimer: NodeJS.Timeout | null = null;
	const pendingReplyCleanupTimers = new Set<NodeJS.Timeout>();
	let currentCtx: ExtensionContext | null = null;
	let currentInbound: InboundContext | null = null;
	/** Inbound msg_id deferred on agent_end while recovery runs (#1333, #1988). */
	let deferredRecoveryInboundId: string | null = null;
	let deferredRecoveryCtx: ExtensionContext | null = null;
	let deferredRecoveryMessage: any = undefined;
	let deferredRecoveryMessages: readonly any[] | undefined = undefined;
	/** Inbound msg_id deferred while inbound-spawned async subagents finish (#1986). */
	let deferredAsyncInboundId: string | null = null;
	let deferredAsyncCtx: ExtensionContext | null = null;
	let deferredAsyncSessionKey: string = DEFAULT_BRIDGE_SESSION_KEY;
	let deferredAsyncZeroSinceMs: number | null = null;
	let deferredAsyncTimer: NodeJS.Timeout | null = null;
	const ASYNC_DEFER_POLL_MS = Math.max(10, options.asyncDeferPollMs ?? 250);
	const ASYNC_DEFER_ZERO_GRACE_MS = Math.max(0, options.asyncDeferZeroGraceMs ?? 1_500);
	let recoverySessionKey: string = DEFAULT_BRIDGE_SESSION_KEY;
	let unsubMalformedRecoveryAborted: (() => void) | null = null;
	/** True once Pi emits message_start for currentInbound (#1226). */
	let inboundDelivered = false;
	/** Re-entrancy guard while finalizeCurrentInbound is awaiting I/O (#1226). */
	let finalizingInbound = false;
	/** Monotonic generation incremented on session_start and cleanShutdown (#1226). */
	let sessionGeneration = 0;
	/** msg_ids whose response send is already owned by an in-flight finalizer (#1226). */
	const finalizingMsgIds = new Set<string>();
	/** Undelivered inbound msg_ids closed by cleanShutdown() whose followUp copy may still sit in Pi's queue (#1226). */
	const closedInboundMsgIds = new Set<string>();
	/** Delivered inbound msg_ids that had pending followUp steers when cleanShutdown() ran (#1226). */
	const closedSteerTargetIds = new Set<string>();
	/** #1429/#1430: minimum active inject_attempt per msg_id so older queued followUp copies are suppressed. */
	const supersededInboundAttempts = new Map<string, number>();
	const MAX_CLOSED_INBOUND_IDS = 500;
	const reloadQueueTtlMs = options.reloadQueueTtlMs ?? RELOAD_QUEUE_TTL_MS;
	let reloadDrainTimer: NodeJS.Timeout | null = null;
	let lastReloadHandoff: { project: string; sessionId: string } | null = null;
	let lastTurnStopReason: string | null = null;
	let pendingSettledAction:
		| { kind: "reinject"; inbound: InboundContext; gen: number; ctx?: ExtensionContext | null }
		| { kind: "drain"; gen: number; ctx?: ExtensionContext | null }
		| null = null;
	/** True while an agent run is active (agent_start -> agent_end) (#1226). */
	let agentRunning = false;
	/** True only during the pre-run window between before_agent_start and agent_start/agent_end/agent_settled (#1466). */
	let beforeAgentStartPending = false;
	/** Last peer-visible busy value published to registry/card (#1466). */
	let lastReportedBusy = false;
	let bundledInbounds: InboundContext[] = [];
	let processingInbound = false;
	/** Set when the active inbound is killed mid-turn so agent_end drains queued follow-ups (#1384). */
	let pendingDrainAfterKill = false;

	function rememberClosedId(target: Set<string>, msgId: string): void {
		if (!msgId || target.has(msgId)) return;
		if (target.size >= MAX_CLOSED_INBOUND_IDS) {
			const oldest = target.values().next().value;
			if (oldest !== undefined) target.delete(oldest);
		}
		target.add(msgId);
	}

	function rememberSupersededAttempt(msgId: string, minAttempt: number): void {
		if (!msgId || minAttempt <= 0) return;
		const existing = supersededInboundAttempts.get(msgId);
		if (existing !== undefined && existing >= minAttempt) return;
		if (existing === undefined && supersededInboundAttempts.size >= MAX_CLOSED_INBOUND_IDS) {
			const oldest = supersededInboundAttempts.keys().next().value;
			if (oldest !== undefined) supersededInboundAttempts.delete(oldest);
		}
		supersededInboundAttempts.set(msgId, minAttempt);
	}

	function isSupersededComsMessage(msg: any): boolean {
		if (msg?.role !== "custom" || !msg?.details || typeof msg.details !== "object") return false;
		const d = msg.details;
		const attempt = typeof d.inject_attempt === "number" ? d.inject_attempt : 0;
		if (typeof d.msg_id === "string") {
			const minAttempt = supersededInboundAttempts.get(d.msg_id);
			if (minAttempt !== undefined && attempt < minAttempt) return true;
		}
		if (Array.isArray(d.bundled_msg_ids)) {
			for (const id of d.bundled_msg_ids) {
				if (typeof id !== "string") continue;
				const minAttempt = supersededInboundAttempts.get(id);
				if (minAttempt !== undefined && attempt < minAttempt) return true;
			}
		}
		return false;
	}

	function isClosedComsMessage(msg: any): boolean {
		if (msg?.role !== "custom" || !msg?.details || typeof msg.details !== "object") return false;
		const d = msg.details;
		if (typeof d.msg_id === "string" && closedInboundMsgIds.has(d.msg_id)) return true;
		if (
			d.steer === true
			&& typeof d.target_msg_id === "string"
			&& (closedInboundMsgIds.has(d.target_msg_id) || closedSteerTargetIds.has(d.target_msg_id))
		) {
			return true;
		}
		if (
			Array.isArray(d.bundled_msg_ids)
			&& d.bundled_msg_ids.some((id: unknown) => typeof id === "string" && closedInboundMsgIds.has(id))
		) {
			return true;
		}
		return false;
	}

	function extractAssistantText(message: any): string {
		if (!message || message.role !== "assistant") return "";
		if (typeof message.content === "string") return message.content;
		if (Array.isArray(message.content)) {
			return message.content
				.filter((b: any) => b && b.type === "text" && typeof b.text === "string")
				.map((b: any) => b.text)
				.join("\n");
		}
		return "";
	}

	function isAutoCaptureReplyBlocked(targetSession: string): boolean {
		return (
			processingInbound
			&& inboundDelivered
			&& !userMessageDuringInbound
			&& currentInbound !== null
			&& !currentInbound.fulfilled
			&& targetSession === currentInbound.sender_session
		);
	}

	/** Busy state is peer-visible (#924 §3): rewrite the registry entry the
	 *  moment processingInbound flips so peers' busy indicators track the
	 *  transition immediately, not on the next 30s keepalive heartbeat. */
	function setProcessingInbound(value: boolean): void {
		if (processingInbound === value) return;
		processingInbound = value;
		log.debug("busy_transition", value);
		writeLiveRegistry();
	}

	/** True while Pi is executing an agent turn. Prefers live ctx.isIdle() when available so a
	 *  missed agent_end/agent_settled or failed before_agent_start self-heals; falls back to
	 *  lifecycle flags (agentRunning || beforeAgentStartPending) when ctx.isIdle is unavailable (#1466). */
	function isAgentBusy(ctx?: ExtensionContext | null): boolean {
		const activeCtx = typeof ctx?.isIdle === "function" ? ctx : currentCtx;
		if (activeCtx && isLiveExtensionCtx(activeCtx) && typeof activeCtx.isIdle === "function") {
			try {
				const idle = activeCtx.isIdle();
				if (typeof idle === "boolean") return !idle;
			} catch {
				// Fall through to lifecycle flags if ctx.isIdle() throws.
			}
		}
		return agentRunning || beforeAgentStartPending;
	}

	/** Refresh the live registry + ping card whenever peer-visible busy transitions (or forced) (#1466). */
	function syncBusyState(
		ctx?: ExtensionContext | null,
		opts?: { force?: boolean; syncRegistry?: boolean; reason?: string },
	): void {
		const busyNow = processingInbound || isAgentBusy(ctx);
		const busyChanged = busyNow !== lastReportedBusy;
		if (busyChanged) {
			log.debug("agent_busy_transition", {
				busy: busyNow,
				agentRunning,
				beforeAgentStartPending,
				processingInbound,
				...(opts?.reason ? { reason: opts.reason } : {}),
			});
		}
		if (opts?.syncRegistry === false) return;
		if (identity && !shuttingDown && (opts?.force || busyChanged)) {
			writeLiveRegistry(ctx);
		}
	}

	/** #1083: this peer's own active workload — agents from the orchestrator bridge, tasks from
	 *  the published task store, crons from the orchestrator (session crons exist ONLY there).
	 *  Null when any source is absent: a partial count would be a guess, and the viewer must show
	 *  `unknown` instead. No filesystem fallback: this reads own in-process state only. */
	function ownWorkload(): { counts: PeerWorkloadCounts; active: ActiveWorkload; tasksSummary: TasksSummary | null } | null {
		const sessionKey = resolveOwnPiSessionId(currentCtx) || undefined;
		const sources = publishedWorkloadSources(sessionKey);
		const store = publishedTaskStore(sessionKey) as { list?: () => unknown[] } | null;
		if (!sources || typeof store?.list !== "function") {
			log.debug("workload_sources_missing", { agentsAndCrons: !!sources, tasks: typeof store?.list === "function" });
			return null;
		}
		try {
			const all = (store.list() ?? []) as any[];
			// #1084: a blocker that is completed (or gone from the store) no longer holds the task,
			// so the flag is derived from the blocker's own status, not from the ids alone.
			const statusById = new Map(all.map((t) => [String(t?.id ?? ""), String(t?.status ?? "")]));
			const tasks: WorkloadTask[] = all.map((t) => ({
				id: String(t?.id ?? "?"),
				status: String(t?.status ?? ""),
				subject: String(t?.subject ?? ""),
				// #1084: the requester's detail pane shows owner and description; both are the
				// peer's own fields, so they travel with the projection instead of a second request.
				owner: String(t?.owner ?? ""),
				description: String(t?.description ?? ""),
				// #1082: the drilldown marks blocked tasks, so the open blockers survive the projection.
				blockedBy: openBlockers(Array.isArray(t?.blockedBy) ? t.blockedBy.map(String) : [], statusById),
				// #1090: the drilldown tags the owner's rows; the agent-task count ignores them.
				assignee: String(t?.assignee ?? "llm"),
			}));
			return { ...collectWorkload(sources.agents(), tasks, sources.crons()), tasksSummary: summarizeTaskList(all) };
		} catch (err) {
			log.warn("workload_collect_failed", err instanceof Error ? err.message : String(err));
			return null;
		}
	}

	/** #1080: resolve this peer's own Pi session ID from its ExtensionContext first, before
	 *  orchestrator's session_start sets `__piConfigSessionId` (coms loads alphabetically earlier). */
	function resolveOwnPiSessionId(ctx?: ExtensionContext | null): string {
		const fromCtx = ctx?.sessionManager?.getSessionId?.();
		if (typeof fromCtx === "string" && fromCtx.trim()) return fromCtx.trim();
		if (identity?.pi_session_id) return identity.pi_session_id;
		const fromGlobal = (globalThis as any).__piConfigSessionId;
		return typeof fromGlobal === "string" ? fromGlobal.trim() : "";
	}

	/** #1080: compute the exact TaskStore file path this peer's pitasks instance reads/watches.
	 *  Prefer the live published TaskStore's own filePath first so mid-session PI_TASKS /
	 *  PI_TASK_SCOPE mutations never desync advertised task_store_path from pitasks. */
	function resolveOwnTaskStorePath(piSessionId: string, cwd: string): string | null {
		const liveStore = publishedTaskStore(piSessionId || undefined) as { filePath?: string } | null;
		const publishedFilePath = typeof liveStore?.filePath === "string" && liveStore.filePath.trim()
			? liveStore.filePath.trim()
			: null;
		if (publishedFilePath) {
			log.debug("own_task_store_path_resolved", {
				source: "published_task_store",
				hasPiSessionId: Boolean(piSessionId),
				hasStorePath: true,
			});
			return publishedFilePath;
		}
		const storePath = resolveStorePath(piSessionId || undefined, {
			cwd,
			piTasks: initialPiTasks,
			taskScope: initialTaskScope,
		}) ?? null;
		log.debug("own_task_store_path_resolved", {
			source: "fallback_store_path",
			hasPiSessionId: Boolean(piSessionId),
			hasStorePath: Boolean(storePath),
		});
		return storePath;
	}

	/** Write a live registry entry snapshot (shared by the keepalive timer and
	 *  busy transitions). Fail-soft. */
	function writeLiveRegistry(busyCtx?: ExtensionContext | null): void {
		if (!identity || shuttingDown) return;
		try {
			const ctx = currentCtx;
			const piSessionId = resolveOwnPiSessionId(ctx);
			const taskStorePath = resolveOwnTaskStorePath(piSessionId, identity.cwd);
			identity.pi_session_id = piSessionId;
			identity.task_store_path = taskStorePath;
			const workload = ownWorkload();
			const busy = processingInbound || isAgentBusy(busyCtx ?? ctx);
			syncContainerBusyMarker(busy);
			const containerName = (process.env.PI_COMS_CONTAINER_NAME || "").trim() || undefined;
			const hostPidParsed = Number.parseInt((process.env.PI_COMS_HOST_PID || "").trim(), 10);
			const hostPid = Number.isInteger(hostPidParsed) && hostPidParsed > 0 ? hostPidParsed : undefined;
			const instanceId = (process.env.PI_COMS_INSTANCE_ID || "").trim() || undefined;
			const effectivePid = hostPid ?? (containerName ? 0 : process.pid);
			const liveProvider = (typeof ctx?.model?.provider === "string" && ctx.model.provider.trim() ? ctx.model.provider.trim() : undefined) ?? identity.provider;
			const ctxPct = Math.round(ctx?.getContextUsage?.()?.percent ?? 0);
			const queueDepth = getPendingInboundCount();
			syncSharedWsHubClient();
			if (wsHubActive && wsHubClient?.isConnected()) {
				void wsHubClient.rpc("coms", "heartbeat", {
					purpose: identity.purpose,
					...(liveProvider ? { provider: liveProvider } : {}),
					model: ctx?.model?.id ?? identity.model,
					context_used_pct: ctxPct,
					queue_depth: queueDepth,
					busy,
					tasks_summary: workload?.tasksSummary ?? null,
					workload: workload?.counts ?? null,
				}).catch(() => { /* best-effort */ });
				wsHubClient.updateSession({
					status: busy ? "working" : "idle",
					model: ctx?.model?.id ?? identity.model,
					purpose: identity.purpose,
				});
				lastReportedBusy = busy;
				return;
			}
		} catch (err) {
			log.warn("live_registry_write_failed", err instanceof Error ? err.message : String(err));
		}
	}

	/**
	 * Unified outbound envelope transport: routes exclusively over `pi-ws-server` RPC.
	 */
	async function sendEnvelope(
		endpoint: string,
		envelope: Envelope | Pong | { type: string; msg_id?: string; [k: string]: any },
	): Promise<any> {
		if (!isWsHubEndpoint(endpoint)) {
			throw new Error(`coms: invalid non-ws-hub endpoint (${endpoint})`);
		}
		const targetSessionId = extractWsHubSessionId(endpoint);
		if (!targetSessionId) throw new Error(`Invalid ws-hub endpoint: ${endpoint}`);
		syncSharedWsHubClient();
		if (wsHubRebindRegisterPromise) {
			await wsHubRebindRegisterPromise;
		}
		if (!wsHubClient || !wsHubClient.isConnected()) {
			throw new Error("coms: pi-ws-server client is not connected");
		}
		const envType = (envelope as any)?.type;
		const baseParams = { ...(envelope as Record<string, unknown>), targetSessionId };
		switch (envType) {
			case "prompt":
				return await wsHubClient.rpc(
					"coms",
					"send",
					{ ...baseParams, queueIfOffline: true },
					{ targetSessionId, msgId: typeof (envelope as any).msg_id === "string" ? (envelope as any).msg_id : undefined },
				);
			case "response":
				return await wsHubClient.rpc("coms", "reply", baseParams, { targetSessionId });
			case "progress":
				return await wsHubClient.rpc("coms", "progress", baseParams, { targetSessionId });
			case "queue_manage":
				return await wsHubClient.rpc("coms", "queue", baseParams, { targetSessionId });
			case "describe":
				return await wsHubClient.rpc("coms", "describe", baseParams, { targetSessionId });
			case "ping":
				return await wsHubClient.rpc("coms", "ping", baseParams, { targetSessionId });
			case "shutdown":
				return await wsHubClient.rpc("coms", "shutdown", baseParams, { targetSessionId });
			case "task_update":
				return await wsHubClient.rpc("coms", "task_update", baseParams, { targetSessionId });
			case "task_manage":
				return await wsHubClient.rpc("coms", "task_manage", baseParams, { targetSessionId });
			case "presence":
				return { type: "ack", msg_id: (envelope as any).msg_id ?? "" };
			default:
				throw new Error(`Unsupported ws-hub COMS envelope type: ${String(envType)}`);
		}
	}

	/** Lightweight virtual socket sink that bridges `pi-ws-server` RPC callbacks into envelope handlers. */
	function createRpcSocketAdapter(): { socket: RpcSocketLike; result: Promise<any> } {
		let buf = "";
		let settled = false;
		let resolveFn!: (val: any) => void;
		const result = new Promise<any>((resolve) => { resolveFn = resolve; });
		const finish = () => {
			if (settled) return;
			settled = true;
			const firstLine = buf.trim().split("\n")[0] || "";
			if (!firstLine) {
				resolveFn({ ok: true });
				return;
			}
			try {
				resolveFn(JSON.parse(firstLine));
			} catch {
				resolveFn({ ok: true });
			}
		};
		const fake: RpcSocketLike = {
			write(data: string | Buffer) {
				buf += typeof data === "string" ? data : data.toString("utf8");
				return true;
			},
			end(data?: string | Buffer | (() => void), cb?: () => void) {
				if (typeof data === "function") {
					finish();
					data();
					return fake;
				}
				if (data !== undefined) {
					buf += typeof data === "string" ? data : data.toString("utf8");
				}
				finish();
				if (typeof cb === "function") cb();
				return fake;
			},
			destroy() {
				finish();
				return fake;
			},
			unref() {
				return fake;
			},
		};
		return { socket: fake, result };
	}

	function mapHubPeerToRegistryEntry(p: any): (RegistryEntry & { project: string }) | null {
		if (!p || typeof p !== "object" || typeof p.coms_session_id !== "string" || typeof p.name !== "string") {
			return null;
		}
		return {
			coms_session_id: p.coms_session_id,
			name: p.name,
			project: typeof p.project === "string" && p.project ? p.project : "default",
			purpose: typeof p.purpose === "string" ? p.purpose : "",
			...(typeof p.provider === "string" ? { provider: p.provider } : {}),
			model: typeof p.model === "string" ? p.model : "unknown",
			color: typeof p.color === "string" ? p.color : "#88c0d0",
			pid: Number.isInteger(p.pid) ? p.pid : 0,
			endpoint: typeof p.endpoint === "string" && p.endpoint ? p.endpoint : `${WS_HUB_ENDPOINT_PREFIX}${p.coms_session_id}`,
			cwd: typeof p.cwd === "string" ? p.cwd : "",
			started_at: typeof p.started_at === "string" ? p.started_at : nowIso(),
			heartbeat_at: typeof p.heartbeat_at === "string" ? p.heartbeat_at : nowIso(),
			explicit: p.explicit === true,
			version: 1,
			...(typeof p.pi_session_id === "string" ? { pi_session_id: p.pi_session_id } : {}),
			...(typeof p.task_store_path === "string" || p.task_store_path === null ? { task_store_path: p.task_store_path } : {}),
			...(typeof p.origin === "string" ? { origin: p.origin } : {}),
			...(typeof p.container === "string" ? { container: p.container } : {}),
			...(Number.isInteger(p.host_pid) ? { host_pid: p.host_pid } : {}),
			...(typeof p.instance_id === "string" ? { instance_id: p.instance_id } : {}),
			...(p.remote === true ? { remote: true } : {}),
			...(typeof p.machine === "string" && p.machine.trim() ? { machine: p.machine.trim() } : {}),
			busy: p.busy === true,
			queue_depth: typeof p.queue_depth === "number" ? p.queue_depth : 0,
			context_used_pct: typeof p.context_used_pct === "number" ? p.context_used_pct : 0,
			workload: parseRegistryWorkload(p.workload),
		};
	}

	async function listWsHubPeers(project?: string): Promise<Array<RegistryEntry & { project: string }>> {
		syncSharedWsHubClient();
		if (wsHubRebindRegisterPromise) {
			await wsHubRebindRegisterPromise;
		}
		if (!wsHubActive || !wsHubClient?.isConnected()) return [];
		try {
			const res = await wsHubClient.rpc<{ peers?: any[] }>(
				"coms",
				"peers",
				project && project !== "*" ? { project } : {},
			);
			const list = Array.isArray(res?.peers) ? res.peers : [];
			const out: Array<RegistryEntry & { project: string }> = [];
			for (const item of list) {
				const mapped = mapHubPeerToRegistryEntry(item);
				if (mapped) out.push(mapped);
			}
			return out;
		} catch (err) {
			log.debug("ws_hub_list_peers_failed", err instanceof Error ? err.message : String(err));
			return [];
		}
	}

	function cancelPeerIdleTimer(state: PeerIdleWakeState | undefined, sid: string, reason: string): void {
		if (!state?.timer) return;
		try { clearTimeout(state.timer); } catch { /* ignore */ }
		state.timer = null;
		log.debug("peer_stalled_idle_timer_cancelled", { sid, reason });
	}

	function clearPeerIdleWake(sid: string, reason = "peer_removed"): void {
		const state = peerIdleWakeStates.get(sid);
		cancelPeerIdleTimer(state, sid, reason);
		peerIdleWakeStates.delete(sid);
	}

	function clearAllPeerIdleWakes(reason = "shutdown"): void {
		for (const [sid, state] of peerIdleWakeStates.entries()) {
			cancelPeerIdleTimer(state, sid, reason);
		}
		peerIdleWakeStates.clear();
	}

	function markPeerReplied(sid: string | null | undefined, source: "response" | "prompt"): void {
		if (!sid) return;
		const active = isPeerCardActive(peerCards.get(sid));
		let state = peerIdleWakeStates.get(sid);
		if (!state) {
			state = {
				timer: null,
				wokeThisIdleEpisode: !active,
				wasActive: active,
				lastReplyAt: active ? Date.now() : 0,
			};
			peerIdleWakeStates.set(sid, state);
		} else {
			cancelPeerIdleTimer(state, sid, source);
			if (active) {
				// Record brief reply timestamp instead of permanently suppressing the next idle episode,
				// so mid-work questions do not hide a later silent stall while agent_end replies right
				// before busy:false still suppress double wakes (#1682).
				state.lastReplyAt = Date.now();
			} else {
				state.wokeThisIdleEpisode = true;
				state.lastReplyAt = 0;
			}
		}
		log.debug("peer_stalled_idle_suppressed_by_message", { sid, source, active });
	}

	function resolvePeerComsSessionId(hubSessionId: string): string | null {
		if (!hubSessionId) return null;
		if (peerCards.has(hubSessionId) || knownPeerSessions.has(hubSessionId) || peerPiSessionIds.has(hubSessionId)) {
			return hubSessionId;
		}
		for (const [comsSid, piSid] of peerPiSessionIds.entries()) {
			if (piSid === hubSessionId) return comsSid;
		}
		return null;
	}

	function resolveHubClientForTaskQueries(): WsHubClient | null {
		syncSharedWsHubClient();
		if (wsHubClient?.isConnected()) return wsHubClient;
		const shared = resolveSessionWsHubClient();
		return shared?.isConnected() ? shared : null;
	}

	function refreshPeerTasksFromHub(sid: string): Promise<Array<Record<string, any>> | null> {
		if (!identity || shuttingDown || !sid || sid === identity.coms_session_id) {
			return Promise.resolve(null);
		}
		const existing = peerTaskRefreshInFlight.get(sid);
		if (existing) return existing;
		const client = resolveHubClientForTaskQueries();
		if (!client) {
			log.debug("peer_task_refresh_skipped", { sid, reason: "ws_hub_not_connected" });
			return Promise.resolve(null);
		}
		const targetPiSid = peerPiSessionIds.get(sid) || sid;
		const gen = sessionGeneration;
		const seqBefore = peerTaskEventSeq.get(sid) ?? 0;
		const req = client
			.rpc<{ tasks?: Array<Record<string, any>> }>(
				"task",
				"list",
				{ session: targetPiSid },
				{ timeoutMs: 3_000 },
			)
			.then((res) => {
				if (shuttingDown || sessionGeneration !== gen) return null;
				if (!peerCards.has(sid) && !knownPeerSessions.has(sid)) return null;
				const tasks = Array.isArray(res?.tasks) ? res.tasks : [];
				if ((peerTaskEventSeq.get(sid) ?? 0) !== seqBefore) {
					log.debug("peer_task_snapshot_stale_rpc_discarded", { sid, targetPiSid, seqBefore });
					return peerTaskSnapshots.get(sid) ?? tasks;
				}
				peerTaskSnapshots.set(sid, tasks);
				delegatedPendingTasks.delete(sid);
				log.debug("peer_task_snapshot_refreshed", { sid, targetPiSid, count: tasks.length });
				return tasks;
			})
			.catch((err) => {
				log.warn("peer_task_refresh_failed", {
					sid,
					targetPiSid,
					error: err instanceof Error ? err.message : String(err),
				});
				return null;
			})
			.finally(() => {
				if (peerTaskRefreshInFlight.get(sid) === req) {
					peerTaskRefreshInFlight.delete(sid);
				}
			});
		peerTaskRefreshInFlight.set(sid, req);
		return req;
	}

	function getPeerUnfinishedOwnTaskCount(sid: string): number {
		if (!identity) return 0;
		if (peerTaskSnapshots.has(sid)) {
			return countUnfinishedComsOriginTasks(peerTaskSnapshots.get(sid), identity.coms_session_id);
		}
		return delegatedPendingTasks.get(sid) ?? 0;
	}

	function evaluatePeerIdleWake(sid: string, opts?: { forceTaskCheck?: boolean; skipFetch?: boolean }): void {
		if (!identity || shuttingDown || sid === identity.coms_session_id) return;
		const card = peerCards.get(sid);
		if (!card) {
			clearPeerIdleWake(sid, "missing_card");
			return;
		}
		const active = isPeerCardActive(card);
		let state = peerIdleWakeStates.get(sid);
		if (!state) {
			state = { timer: null, wokeThisIdleEpisode: false, wasActive: active, lastReplyAt: 0 };
			peerIdleWakeStates.set(sid, state);
		}

		if (active) {
			const becameActive = !state.wasActive;
			state.wasActive = true;
			if (becameActive) {
				// Re-arm one-shot idle wake only after peer transitions back to active/busy.
				state.wokeThisIdleEpisode = false;
				state.lastReplyAt = 0;
			}
			const reason = card.busy ? "busy" : (card.workload?.agents ?? 0) > 0 ? "agents" : "queue";
			cancelPeerIdleTimer(state, sid, reason);
			return;
		}

		// Peer is truly idle (!busy && (workload?.agents ?? 0) === 0 && (queue_depth ?? 0) === 0).
		const becameIdle = state.wasActive;
		state.wasActive = false;
		if (becameIdle && state.lastReplyAt > 0) {
			const sinceReply = Date.now() - state.lastReplyAt;
			state.lastReplyAt = 0;
			if (sinceReply <= recentReplyGraceMs) {
				state.wokeThisIdleEpisode = true;
				cancelPeerIdleTimer(state, sid, "recent_reply");
				log.debug("peer_stalled_idle_suppressed_by_recent_reply", { sid, sinceReply });
				return;
			}
		}
		if (state.wokeThisIdleEpisode) {
			cancelPeerIdleTimer(state, sid, "already_woke_episode");
			return;
		}

		// Avoid re-querying pi-ws-server on routine 30s heartbeats while a timer is already armed;
		// the timer re-verifies remaining tasks before firing, and task.changed / task_update pass forceTaskCheck.
		if (state.timer && !opts?.forceTaskCheck) return;

		const gen = sessionGeneration;
		if (!opts?.skipFetch && (!peerTaskSnapshots.has(sid) || opts?.forceTaskCheck)) {
			void refreshPeerTasksFromHub(sid).then((tasks) => {
				if (tasks !== null && !shuttingDown && sessionGeneration === gen) {
					evaluatePeerIdleWake(sid, { forceTaskCheck: opts?.forceTaskCheck, skipFetch: true });
				}
			});
			if (!peerTaskSnapshots.has(sid)) return;
		}

		const unfinishedCount = getPeerUnfinishedOwnTaskCount(sid);
		if (unfinishedCount === 0) {
			cancelPeerIdleTimer(state, sid, "tasks_completed");
			return;
		}

		if (state.timer) return;

		const peerName = card.name;
		const timer = setTimeout(async () => {
			const currentState = peerIdleWakeStates.get(sid);
			if (currentState?.timer === timer) currentState.timer = null;
			if (shuttingDown || !identity || sessionGeneration !== gen) return;
			const preCard = peerCards.get(sid);
			if (!preCard) return;
			if (isPeerCardActive(preCard)) {
				log.debug("peer_stalled_idle_wake_aborted", { sid, peer: preCard.name, reason: "became_active" });
				return;
			}
			if (currentState?.wokeThisIdleEpisode) {
				log.debug("peer_stalled_idle_wake_aborted", { sid, peer: preCard.name, reason: "already_woke" });
				return;
			}
			const refreshed = await refreshPeerTasksFromHub(sid);
			if (shuttingDown || !identity || sessionGeneration !== gen) return;
			if (refreshed === null) {
				log.warn("peer_stalled_idle_wake_aborted", { sid, peer: preCard.name, reason: "task_refresh_failed" });
				return;
			}
			const liveCard = peerCards.get(sid);
			const liveState = peerIdleWakeStates.get(sid);
			if (!liveCard) return;
			if (isPeerCardActive(liveCard)) {
				log.debug("peer_stalled_idle_wake_aborted", { sid, peer: liveCard.name, reason: "became_active" });
				return;
			}
			if (liveState?.wokeThisIdleEpisode) {
				log.debug("peer_stalled_idle_wake_aborted", { sid, peer: liveCard.name, reason: "already_woke" });
				return;
			}
			const remaining = getPeerUnfinishedOwnTaskCount(sid);
			if (remaining === 0) {
				log.debug("peer_stalled_idle_wake_aborted", { sid, peer: liveCard.name, reason: "tasks_completed" });
				return;
			}
			const name = sanitizeComsName(liveCard.name);
			const taskSummary = `${remaining} unfinished task${remaining === 1 ? "" : "s"}`;
			const content = `📡 Peer stalled idle: ${name} has ${taskSummary} assigned by you and is idle (0 active agents, queue 0) [${new Date().toISOString()}]`;
			try {
				sendTurnMessage(
					{
						customType: COMS_PEER_STALLED_CUSTOM_TYPE,
						content,
						display: true,
						details: { peer: name, sid, unfinishedTasks: remaining },
					},
					"(empty message)",
				);
				if (liveState) liveState.wokeThisIdleEpisode = true;
				log.info("peer_stalled_idle_wake_fired", { sid, peer: name, unfinishedTasks: remaining, delayMs: stalledIdleWakeMs });
			} catch (err) {
				log.warn("peer_stalled_idle_wake_send_failed", {
					sid,
					peer: name,
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}, stalledIdleWakeMs);
		try { (timer as any).unref?.(); } catch { /* ignore */ }
		state.timer = timer;
		log.debug("peer_stalled_idle_timer_started", {
			sid,
			peer: peerName,
			unfinishedTasks: unfinishedCount,
			delayMs: stalledIdleWakeMs,
		});
	}

	function markPeerKilled(target: { name?: string; project?: string; sessionId?: string }): void {
		if (!target) return;
		if (target.project && identity && target.project !== identity.project) return;
		let matchedSid = false;
		if (target.sessionId) {
			explicitlyKilledSessions.add(target.sessionId);
			clearPeerIdleWake(target.sessionId, "explicit_kill");
			matchedSid = true;
		}
		if (target.name) {
			for (const [sid, card] of peerCards.entries()) {
				if (card.name === target.name) {
					explicitlyKilledSessions.add(sid);
					clearPeerIdleWake(sid, "explicit_kill");
					matchedSid = true;
				}
			}
			for (const [sid, knownName] of knownPeerSessions.entries()) {
				if (knownName === target.name) {
					explicitlyKilledSessions.add(sid);
					clearPeerIdleWake(sid, "explicit_kill");
					matchedSid = true;
				}
			}
			if (!matchedSid) {
				explicitlyKilledNames.set(target.name, Date.now() + EXPLICIT_KILL_NAME_TTL_MS);
			}
		}
		log.debug("peer_marked_explicitly_killed", {
			name: target.name ?? null,
			project: target.project ?? null,
			sessionId: target.sessionId ?? null,
			matchedSid,
		});
	}

	function consumeExplicitlyKilled(sid: string, name: string): boolean {
		if (explicitlyKilledSessions.delete(sid)) return true;
		const expiresAt = explicitlyKilledNames.get(name);
		if (expiresAt !== undefined) {
			explicitlyKilledNames.delete(name);
			if (expiresAt > Date.now()) return true;
		}
		return false;
	}

	function hasAnyBusySameProjectPeer(): boolean {
		if (!identity || shuttingDown) return false;
		for (const [sid, card] of peerCards.entries()) {
			if (sid === identity.coms_session_id) continue;
			if (card.staleCount >= 3) continue;
			if (isPeerCardActive(card)) return true;
		}
		return false;
	}

	function syncHasBusyComsPeersBridge(sessionKey: string): void {
		if (unregisterHasBusyComsPeers && busyPeersBridgeSessionKey === sessionKey) return;
		unregisterHasBusyComsPeers?.();
		busyPeersBridgeSessionKey = sessionKey;
		unregisterHasBusyComsPeers = publishHasBusyComsPeers(hasAnyBusySameProjectPeer, sessionKey);
	}

	function announcePeerLeft(sid: string, fallbackName?: string, opts?: { expectedLeave?: boolean }): boolean {
		clearPeerIdleWake(sid, "peer_left");
		if (!knownPeerSessions.has(sid)) {
			peerPiSessionIds.delete(sid);
			peerTaskSnapshots.delete(sid);
			peerTaskEventSeq.delete(sid);
			delegatedPendingTasks.delete(sid);
			peerTaskRefreshInFlight.delete(sid);
			return false;
		}
		const name = knownPeerSessions.get(sid) ?? fallbackName ?? sid;
		knownPeerSessions.delete(sid);
		const wasExplicitlyKilled = consumeExplicitlyKilled(sid, name);
		const expectedLeave = opts?.expectedLeave === true;
		const unfinishedCount =
			!shuttingDown && !wasExplicitlyKilled && !expectedLeave && identity
				? getPeerUnfinishedOwnTaskCount(sid)
				: 0;
		peerPiSessionIds.delete(sid);
		peerTaskSnapshots.delete(sid);
		peerTaskEventSeq.delete(sid);
		delegatedPendingTasks.delete(sid);
		peerTaskRefreshInFlight.delete(sid);
		const shouldWake = !shuttingDown && !wasExplicitlyKilled && !expectedLeave && unfinishedCount > 0;
		if (!shouldWake && !shouldAnnouncePeerLeft(peerCards.values(), name)) return false;
		const taskDetail = `${unfinishedCount} unfinished task${unfinishedCount === 1 ? "" : "s"} assigned by you`;
		const content = shouldWake
			? `📡 Peer left: ${name} (${taskDetail}) [${new Date().toISOString()}]`
			: `📡 Peer left: ${name} [${new Date().toISOString()}]`;
		const details = shouldWake
			? { peer: name, unfinishedTasks: unfinishedCount, unexpected: true }
			: { peer: name };
		if (shouldWake) {
			log.info("peer_left_unexpected_wake", { peer: name, sid, unfinishedTasks: unfinishedCount });
			try {
				sendTurnMessage(
					{ customType: COMS_PEER_LEFT_CUSTOM_TYPE, content, display: true, details },
					"(empty message)",
				);
			} catch (err) {
				log.warn("peer_left_unexpected_wake_send_failed", {
					peer: name,
					sid,
					unfinishedTasks: unfinishedCount,
					error: err instanceof Error ? err.message : String(err),
				});
			}
		} else {
			log.debug("peer_left_silent", { peer: name, sid, wasExplicitlyKilled, expectedLeave, shuttingDown, unfinishedTasks: unfinishedCount });
			try { pi.sendMessage({ customType: COMS_PEER_LEFT_CUSTOM_TYPE, content, display: true, details }, { triggerTurn: false }); } catch {}
		}
		try { pi.events.emit("pidash:coms-peer-event", { customType: COMS_PEER_LEFT_CUSTOM_TYPE, content, details }); } catch {}
		return true;
	}

	function isPiStreaming(ctx?: ExtensionContext | null): boolean {
		const activeCtx = ctx ?? currentCtx;
		if (!activeCtx || !isLiveExtensionCtx(activeCtx)) return agentRunning;
		if (typeof activeCtx.isIdle === "function") {
			return !activeCtx.isIdle();
		}
		return agentRunning;
	}

	function fulfillBundledInbounds(items: InboundContext[], ident: typeof identity, errorReason = "bundled"): void {
		for (const bi of items) {
			if (bi.fulfilled) continue;
			// Fire-and-forget — don't await, don't block finalization
			if (ident) {
				sendEnvelope(bi.sender_endpoint, {
					type: "response",
					msg_id: bi.msg_id,
					sender_session: ident.coms_session_id,
					sender_endpoint: ident.endpoint,
					hops: 0,
					timestamp: nowIso(),
					response: null,
					error: errorReason,
					queued_msg_ids: [],
				}).catch(() => { /* best-effort */ });
			}
			bi.fulfilled = true;
			inboundQueue.delete(bi.msg_id);
		}
	}

	/**
	 * #1442: Guard every `triggerTurn: true` sendMessage call so empty/whitespace
	 * content can never reach the LLM API (Gemini rejects requests ending on a
	 * `role: "model"` turn when empty custom_message content is omitted).
	 */
	function sendTurnMessage(
		msg: { customType: string; content: string; display: boolean; details?: Record<string, unknown> },
		fallback: string,
	): void {
		let content = msg.content;
		if (typeof content !== "string" || content.trim().length === 0) {
			log.warn("empty_turn_message_fallback", { customType: msg.customType, fallback });
			content = fallback;
		}
		pi.sendMessage({ ...msg, content }, { deliverAs: "followUp", triggerTurn: true });
	}

	function injectInbound(
		ib: InboundContext,
		opts: {
			header?: string;
			bundled?: { header: string; content: string; origin?: PromptOrigin; ids: string[]; attempt?: number };
			streaming?: boolean;
			ctx?: ExtensionContext | null;
		} = {},
	): void {
		const origin = opts.bundled ? opts.bundled.origin : ib.origin;
		const selfName = sanitizeComsName(identity?.name ?? "?");
		const sender = sanitizeComsName(ib.sender_name);
		const header = formatComsInboundType(ib.sender_name, selfName, ib.sender_cwd, origin);
		const content = opts.bundled
			? buildInboundContent(opts.bundled.header, opts.bundled.content, null, ib.sender_name, ib.sender_cwd, opts.bundled.origin, ib.sender_session, true)
			: buildInboundContent(opts.header ?? "", ib.prompt, ib.tasks ?? null, ib.sender_name, ib.sender_cwd, ib.origin, ib.sender_session);
		const summaryLine = extractComsInboundSummaryLine({
			prompt: ib.prompt,
			origin,
			bundled: opts.bundled ? { content: opts.bundled.content, ids: opts.bundled.ids, firstOrigin: ib.origin } : undefined,
			fallbackContent: content,
		});
		const attempt = opts.bundled?.attempt ?? (ib.injectAttempt ?? 0);
		const queuedAsFollowUp = opts.streaming === true || (opts.streaming !== false && isPiStreaming(opts.ctx));
		sendTurnMessage(
			{
				customType: COMS_INBOUND_CUSTOM_TYPE,
				content,
				display: true,
				details: {
					msg_id: ib.msg_id,
					header,
					sender,
					target: selfName,
					sender_session: ib.sender_session,
					sender_cwd: ib.sender_cwd,
					...(origin ? { origin } : {}),
					...(opts.bundled && ib.origin ? { summaryOrigin: ib.origin } : {}),
					response_schema: ib.response_schema ?? null,
					summaryLine,
					...(attempt > 0 ? { inject_attempt: attempt } : {}),
					...(opts.bundled ? { bundled_msg_ids: opts.bundled.ids } : {}),
				},
			},
			"(empty message)",
		);
		ib.followUpQueued = queuedAsFollowUp;
	}

	async function drainNextInbound(
		opts: { bundle: boolean; onFail: "reset" | "drop" | "fail_orphans"; streaming?: boolean; ctx?: ExtensionContext | null },
		expectedGen?: number,
	): Promise<void> {
		const isStale = () => shuttingDown || !identity || (expectedGen !== undefined && sessionGeneration !== expectedGen);
		if (isStale()) return;
		const allPending = [...inboundQueue.values()].filter((i) => !i.fulfilled);
		if (allPending.length === 0) {
			if (opts.bundle) bundledInbounds = [];
			currentInbound = null;
			inboundDelivered = false;
			setProcessingInbound(false);
			emitComsQueue();
			return;
		}
		const failOrphanPending = async (orphans: InboundContext[]): Promise<boolean> => {
			const ident = identity!;
			for (let idx = 0; idx < orphans.length; idx++) {
				if (isStale()) return false;
				const orphan = orphans[idx];
				orphan.fulfilled = true;
				inboundQueue.delete(orphan.msg_id);
				finalizingMsgIds.add(orphan.msg_id);
				try {
					await sendEnvelope(orphan.sender_endpoint, {
						type: "response", msg_id: orphan.msg_id,
						sender_session: ident.coms_session_id, sender_endpoint: ident.endpoint,
						hops: 0, timestamp: nowIso(),
						response: null, error: "injection_failed",
						queued_msg_ids: orphans.slice(idx + 1).map(r => r.msg_id),
					});
				} catch (e: any) {
					log.error("orphan_cleanup_failed", orphan.msg_id, e?.message);
				} finally {
					finalizingMsgIds.delete(orphan.msg_id);
				}
			}
			return !isStale();
		};
		if (!opts.bundle) {
			const next = allPending[0];
			currentInbound = next;
			inboundDelivered = false;
			setProcessingInbound(true);
			try {
				injectInbound(next, { streaming: opts.streaming, ctx: opts.ctx });
				writeLiveRegistry();
				maybeRefreshWidget();
				emitComsQueue();
			} catch (drainErr: any) {
				if (opts.onFail === "fail_orphans") {
					log.error("fifo_drain_failed", next.msg_id, drainErr?.message);
					if (!(await failOrphanPending(allPending))) return;
				}
				currentInbound = null;
				inboundDelivered = false;
				setProcessingInbound(false);
				emitComsQueue();
			}
			return;
		}

		const senderPending = selectSenderBundle(allPending);
		if (senderPending.length === 1) {
			const next = senderPending[0];
			currentInbound = next;
			inboundDelivered = false;
			bundledInbounds = [];
			setProcessingInbound(true);
			log.debug("agent_end_fifo_next", next.msg_id, "from", next.sender_name);
			try {
				injectInbound(next, { streaming: opts.streaming, ctx: opts.ctx });
				writeLiveRegistry();
				maybeRefreshWidget();
				emitComsQueue();
			} catch (err: any) {
				if (opts.onFail === "fail_orphans") {
					log.error("fifo_drain_failed", next.msg_id, err?.message);
					if (!(await failOrphanPending(allPending))) return;
				} else if (opts.onFail === "drop") {
					log.error("fifo_drain_failed", next.msg_id, err?.message);
					next.fulfilled = true;
					inboundQueue.delete(next.msg_id);
				}
				currentInbound = null;
				inboundDelivered = false;
				bundledInbounds = [];
				setProcessingInbound(false);
				emitComsQueue();
			}
			return;
		}

		const primary = senderPending[0];
		currentInbound = primary;
		inboundDelivered = false;
		bundledInbounds = senderPending.slice(1);
		setProcessingInbound(true);
		const bundle = buildBundledContent(primary.sender_name, senderPending);
		const bundleAttempt = Math.max(...senderPending.map((ib) => ib.injectAttempt ?? 0));
		log.debug("fifo_bundle", senderPending.length, "from", primary.sender_name, "origins", senderPending.map((ib) => ib.origin ?? "peer").join(","));
		try {
			injectInbound(primary, { bundled: { ...bundle, ids: senderPending.map(i => i.msg_id), attempt: bundleAttempt }, streaming: opts.streaming, ctx: opts.ctx });
			writeLiveRegistry();
			maybeRefreshWidget();
			emitComsQueue();
		} catch (err: any) {
			if (opts.onFail === "fail_orphans") {
				log.error("fifo_bundle_failed", primary.msg_id, err?.message);
				if (!(await failOrphanPending(allPending))) return;
			} else if (opts.onFail === "drop") {
				log.error("fifo_bundle_failed", primary.msg_id, err?.message);
				for (const ib of senderPending) {
					ib.fulfilled = true;
					inboundQueue.delete(ib.msg_id);
				}
			}
			currentInbound = null;
			inboundDelivered = false;
			bundledInbounds = [];
			setProcessingInbound(false);
			emitComsQueue();
		}
	}
	/** True when the agent is running a turn NOT triggered by a coms inbound.
	 *  Set on agent_start, cleared on agent_end. Only true for user-initiated turns. */
	let agentRunningUserTurn = false;
	/** True when currentInbound was set while the agent was running a user turn (#731). */
	let inboundSetDuringUserTurn = false;
	/** True when a real user message landed during an inbound turn (#741). */
	let userMessageDuringInbound = false;
	const comsSendCalledThisTurn: Set<string> = new Set();

	function getPendingInboundCount(): number {
		let count = 0;
		for (const i of inboundQueue.values()) if (!i.fulfilled && i !== currentInbound) count++;
		return count;
	}

	/** Get pending messages from a specific sender still in our queue. */
	function getSenderPending(senderSession: string, excludeMsgId: string): Array<{ msg_id: string; preview: string }> {
		const result: Array<{ msg_id: string; preview: string }> = [];
		for (const ib of inboundQueue.values()) {
			if (ib.sender_session === senderSession && !ib.fulfilled && ib.msg_id !== excludeMsgId) {
				result.push({ msg_id: ib.msg_id, preview: ib.prompt.slice(0, 80) });
			}
		}
		// Re-verify: filter out any entries removed between scan and return
		const filtered = result.filter(r => { const ib = inboundQueue.get(r.msg_id); return ib && !ib.fulfilled; });
		log.debug("getSenderPending", "sender", senderSession, "found", filtered.length);
		return filtered;
	}

	let lastPoolSnapshot = "";
	function maybeRefreshWidget(): void {
		if (!currentCtx || !isLiveExtensionCtx(currentCtx) || !currentCtx.hasUI) return;
		const pc = getPendingInboundCount();
		// Include effective busy state (active turn or running async subagents) and
		// pending-reply progress notes in the refresh key so a progress envelope,
		// busy transition, or workload.agents change re-renders the pool (#924, #1509).
		const busyKey = [...peerCards.entries()]
			.map(([k, v]) => `${k}:${v.staleCount}:${isPeerBusy(v) ? 1 : 0}:${v.workload?.agents ?? ""}:${isPeerSandboxed(v) ? 1 : 0}`)
			.sort()
			.join(",");
		const progressKey = [...pendingReplies.entries()]
			.filter(([, pr]) => pr.progress)
			.map(([id, pr]) => `${id}@${pr.progress!.at}`)
			.sort()
			.join(",");
		const key = `pending=${pc}|busy=${busyKey}|prog=${progressKey}`;
		if (key === lastPoolSnapshot) return;
		lastPoolSnapshot = key;
		emitComsPeers();
		try { installPoolWidget(currentCtx); } catch {}
	}

	function schedulePendingReplyCleanup(msgId: string): void {
		const timer = setTimeout(() => {
			pendingReplyCleanupTimers.delete(timer);
			pendingReplies.delete(msgId);
			maybeRefreshWidget();
		}, PENDING_REPLY_CLEANUP_DELAY_MS);
		timer.unref?.();
		pendingReplyCleanupTimers.add(timer);
	}

	// Phase A stub handlers — each just acks valid envelopes. Phase B replaces these.
	function ackOk(socket: RpcSocketLike, msg_id: string, extra?: Record<string, unknown>): void {
		try {
			socket.write(JSON.stringify({ type: "ack", msg_id, ...(extra ?? {}) }) + "\n");
		} catch {
			// ignore
		}
		try { socket.end(); } catch { /* ignore */ }
	}

	function nack(socket: RpcSocketLike, msg_id: string, error: string): void {
		try {
			socket.write(JSON.stringify({ type: "nack", msg_id, error }) + "\n");
		} catch {
			// ignore
		}
		try { socket.end(); } catch { /* ignore */ }
	}

	/** Return the peer's verified project when it belongs to this session's discovered project peers. */
	function resolveVerifiedPeerProject(sessionId: string | undefined): string | undefined {
		if (!sessionId || !identity) return undefined;
		if (peerCards.has(sessionId)) return identity.project;
		return undefined;
	}

	/** #924 §5: append to the local coms history trail. Fail-soft — delivery
	 *  never waits on history. Every record is stamped with this session's id
	 *  and owner project so project-scoped activity views stay isolated on the shared file;
	 *  `peer_project` is set separately only when the remote peer's project is verified. */
	function appendComsHistory(record: Omit<HistoryRecord, "ts" | "owner"> & { ts?: string }): void {
		appendHistoryRecord(registry.historyPath(), {
			ts: record.ts ?? nowIso(),
			owner: identity?.coms_session_id,
			project: identity?.project,
			...record,
		});
	}

	/** #924 §6: progress signal from the peer processing our prompt. Annotates
	 *  the pending reply — NEVER resolves it — and refreshes the widget. */
	function handleProgress(socket: RpcSocketLike, env: ProgressEnvelope): void {
		ackOk(socket, env.msg_id);
		const pending = pendingReplies.get(env.msg_id);
		if (pending) {
			pending.progress = { note: env.note, at: env.timestamp };
			log.debug("progress_received", env.msg_id, env.note);
			maybeRefreshWidget();
		} else {
			log.debug("progress_orphan", env.msg_id, "from", env.sender_name);
		}
	}

	function handlePrompt(socket: RpcSocketLike, env: PromptEnvelope): void {
		// 1. Hop limit check
		if (typeof env.hops !== "number" || env.hops >= maxHops) {
			nack(socket, env.msg_id, "hops exceeded");
			return;
		}

		// 1a. Bounded recipient-side seen-msg_id deduplication (#1891): a reconnect flush after a
		// delivery ack timeout must never inject or execute the same msg_id twice.
		if (env.msg_id) {
			const seen = seenInboundMsgIds.get(env.msg_id);
			if (seen || inboundQueue.has(env.msg_id)) {
				log.debug("inbound_prompt_deduplicated", env.msg_id, "from", env.sender_name);
				ackOk(socket, env.msg_id, {
					...(seen?.steered ? { steered: true } : {}),
					deduplicated: true,
				});
				return;
			}
		}

		// 1b. STEER (#924 §1): inject into the receiver's IN-FLIGHT turn — never
		// queued, never fulfilled, FIFO state untouched. The running turn's
		// agent_end response (to the ORIGINAL msg_id) naturally reflects the
		// steer. Capped per turn; over-cap steers fall back to the normal queue
		// path so a buggy sender loop cannot flood one turn's context.
		if (env.steer && processingInbound && currentInbound && !currentInbound.fulfilled && identity) {
			if (shouldAcceptSteer(currentInbound.steerCount ?? 0)) {
				currentInbound.steerCount = (currentInbound.steerCount ?? 0) + 1;
				// Inject FIRST — only report success (ack, history, terminal
				// receipt) after the injection actually landed. A steer that fails
				// to inject must not be recorded as delivered.
				let injected = false;
				try {
					const steerSender = sanitizeComsName(env.sender_name);
					const steerTarget = sanitizeComsName(identity.name);
					const steerOrigin = inboundOrigin(env);
					const steerHeader = `steer from ${steerSender} → ${steerTarget} @ ${sanitizeComsName(env.sender_cwd || "?")}${steerOrigin === "user" ? " (from the USER)" : ""}`;
					sendTurnMessage(
						{
							customType: COMS_INBOUND_CUSTOM_TYPE,
							content: buildInboundContent(
								`[STEER from ${steerSender} — mid-turn course correction. Read this BEFORE continuing your current work; it may change instructions.]`,
								env.prompt,
								null,
								env.sender_name,
								env.sender_cwd,
								steerOrigin,
								env.sender_session,
							),
							display: true,
							details: {
								msg_id: env.msg_id,
								header: steerHeader,
								sender: steerSender,
								target: steerTarget,
								...(steerOrigin ? { origin: steerOrigin } : {}),
								steer: true,
								target_msg_id: currentInbound.msg_id,
								summaryLine: extractComsInboundSummaryLine({
									prompt: env.prompt,
									origin: steerOrigin,
								}),
							},
						},
						"(empty message)",
					);
					injected = true;
				} catch (err) {
					log.warn("steer_inject_failed", env.msg_id, err instanceof Error ? err.message : String(err));
				}
				if (injected) {
					rememberSeenInboundMsgId(env.msg_id, true);
					markPeerReplied(env.sender_session, "prompt");
					currentInbound.pendingSteers = (currentInbound.pendingSteers ?? 0) + 1;
					ackOk(socket, env.msg_id, { steered: true });
					log.info("steer_injected", env.msg_id, "into", currentInbound.msg_id, "from", env.sender_name, "count", currentInbound.steerCount);
					appendComsHistory({
						direction: "steer",
						msg_id: env.msg_id,
						peer: env.sender_name,
						...(resolveVerifiedPeerProject(env.sender_session) ? { peer_project: resolveVerifiedPeerProject(env.sender_session) } : {}),
						session: env.sender_session,
						preview: truncatePreview(env.prompt),
						status: `injected into ${currentInbound.msg_id}`,
						origin: inboundOrigin(env),
					});
					// Terminal receipt for the sender's pending entry: the steer was
					// delivered mid-turn; no separate response will ever come for it.
					void sendEnvelope(env.sender_endpoint, {
						type: "response", msg_id: env.msg_id,
						sender_session: identity.coms_session_id, sender_endpoint: identity.endpoint,
						hops: 0, timestamp: nowIso(),
						response: null, error: "steered",
					}).catch(() => { /* best-effort receipt */ });
					return;
				}
				// Injection failed — give the cap slot back and fall through to
				// the normal queue path so the correction still arrives (late)
				// and the sender's pending entry resolves via the normal reply.
				currentInbound.steerCount = Math.max(0, (currentInbound.steerCount ?? 1) - 1);
				appendComsHistory({
					direction: "steer",
					msg_id: env.msg_id,
						peer: env.sender_name,
						...(resolveVerifiedPeerProject(env.sender_session) ? { peer_project: resolveVerifiedPeerProject(env.sender_session) } : {}),
						session: env.sender_session,
						preview: truncatePreview(env.prompt),
						status: "steer_failed — queued normally",
						origin: inboundOrigin(env),
					});
				log.warn("steer_failed_queued", env.msg_id, "from", env.sender_name);
			} else {
				log.warn("steer_cap_exceeded", env.msg_id, "from", env.sender_name, "— queuing normally");
			}
			// fall through to the normal queue path
		}

		// 2. Insert into inbound queue (store message content for FIFO re-injection)
		const inbound: InboundContext = {
			msg_id: env.msg_id,
			hops: env.hops,
			sender_endpoint: env.sender_endpoint,
			sender_session: env.sender_session,
			sender_name: env.sender_name,
			sender_cwd: env.sender_cwd,
			prompt: env.prompt,
			tasks: Array.isArray(env.tasks) ? env.tasks : null,
			conversation_id: env.conversation_id ?? null,
			response_schema: env.response_schema ?? null,
			queued_at: nowIso(),
			fulfilled: false,
			...(env.priority ? { priority: true } : {}),
			origin: inboundOrigin(env),
		};
		// PRIORITY (#924 §4): priority prompts jump ahead of the first
		// non-priority pending inbound; arrival order is preserved among
			// priorities and everything else. The map is rebuilt because Map
			// insertion order IS the FIFO order the agent_end drain walks.
		if (env.priority && inboundQueue.size > 0) {
			const rebuilt = insertInboundByPriority([...inboundQueue.values()], inbound);
			inboundQueue.clear();
			for (const ib of rebuilt) inboundQueue.set(ib.msg_id, ib);
			log.info("inbound_priority_enqueued", env.msg_id, "from", env.sender_name, "depth", getPendingInboundCount());
		} else {
			inboundQueue.set(env.msg_id, inbound);
		}
		appendComsHistory({
			direction: "in",
			msg_id: env.msg_id,
			peer: env.sender_name,
			...(resolveVerifiedPeerProject(env.sender_session) ? { peer_project: resolveVerifiedPeerProject(env.sender_session) } : {}),
			session: env.sender_session,
			preview: truncatePreview(env.prompt),
			status: env.priority ? "queued (priority)" : "queued",
			origin: inboundOrigin(env),
		});
		log.debug("recovery_inbound_enqueued", { msgId: env.msg_id, sender: env.sender_name, state: "queued" });
		maybeRefreshWidget();

		// 3. If already processing another inbound, just queue — turn_end/agent_end will drain FIFO.
		if (processingInbound) {
			rememberSeenInboundMsgId(env.msg_id, false);
			markPeerReplied(env.sender_session, "prompt");
			writeLiveRegistry();
			emitComsQueue();
			ackOk(socket, env.msg_id);

			log.debug("inbound_queued", env.msg_id, "from", env.sender_name, "depth", getPendingInboundCount());
			return;
		}

		// 4. Not busy — inject immediately.
		// If the agent is already running (user turn), this inbound arrives
		// mid-turn via followUp — mark as mixed turn until message_start delivers it (#731, #1226).
		inboundSetDuringUserTurn = agentRunningUserTurn;
		currentInbound = inbound;
		inboundDelivered = false;
		setProcessingInbound(true);
		try {
			injectInbound(inbound);
		} catch (err) {
			const errIb = inboundQueue.get(env.msg_id);
			if (errIb) errIb.fulfilled = true;
			inboundQueue.delete(env.msg_id);
			currentInbound = null;
			inboundDelivered = false;
			setProcessingInbound(false);
			maybeRefreshWidget();
			emitComsQueue();
			nack(socket, env.msg_id, "internal error");
			return;
		}
		rememberSeenInboundMsgId(env.msg_id, false);
		markPeerReplied(env.sender_session, "prompt");
		emitComsQueue();

		// 5. Ack + audit log
		ackOk(socket, env.msg_id);

		log.debug("inbound_prompt", env.msg_id, "from", env.sender_name, "hops", env.hops);
	}

	function handleResponse(socket: RpcSocketLike, env: ResponseEnvelope): void {
		const isRecoveredReplay = env.fallback_delivery === true || env.buffered_offline === true;
		if (isRecoveredReplay && env.msg_id && receivedReplyMsgIds.has(env.msg_id)) {
			log.debug("coms_duplicate_recovered_reply_ignored", { msgId: env.msg_id });
			ackOk(socket, env.msg_id);
			return;
		}
		const pending = pendingReplies.get(env.msg_id);
		if (pending?.internal) {
			if (pending.timer) {
				try { clearTimeout(pending.timer); } catch { /* ignore */ }
				pending.timer = null;
			}
			pendingReplies.delete(env.msg_id);
			log.debug("internal_response_received", { msgId: env.msg_id, hasError: Boolean(env.error) });
			ackOk(socket, env.msg_id);
			pending.resolve?.({ response: env.response, error: env.error ?? null });
			return;
		}
		// Clean up pending outbound tracking
		if (pending?.target_name) {
			const set = pendingOutbound.get(pending.target_name);
			if (set) { set.delete(env.msg_id); if (set.size === 0) pendingOutbound.delete(pending.target_name); }
		}
		if (pending) {
			markReceivedReplyMsgId(env.msg_id);
			if (pending.timer) {
				try { clearTimeout(pending.timer); } catch { /* ignore */ }
				pending.timer = null;
			}
			const queuedMsgIds: string[] = Array.isArray(env.queued_msg_ids) ? env.queued_msg_ids.filter((id: unknown) => typeof id === "string") : [];
			pending.result = { response: env.response, error: env.error ?? null, queued_msg_ids: queuedMsgIds };
			try {
				pending.resolve?.(pending.result);
			} catch (e: any) {
				log.error("resolve_failed", env.msg_id, e?.message);
			}
			// A resolved entry stops rendering its ⏳ progress note — refresh
			// NOW so the widget drops it the moment the reply lands, instead of
			// waiting for the next registry/fs-watch event.
			maybeRefreshWidget();
			log.debug("handleResponse", env.msg_id, "from", env.sender_session.slice(-8), "error", env.error ?? "none");
			appendComsHistory({
				direction: "response_in",
				msg_id: env.msg_id,
				peer: pending.target_name ?? env.sender_session,
				...(pending.target_project ? { peer_project: pending.target_project } : {}),
				preview: truncatePreview(typeof env.response === "string" ? env.response : JSON.stringify(env.response ?? "")),
				status: env.error ? `error: ${env.error}` : "replied",
				error: env.error ?? null,
			});

			// Skip display for bundled/cleared/steered responses — not user-visible.
			// Ack FIRST: the receiver's sendEnvelope is still waiting on this
			// socket's ack — returning before acking would strand its connection
			// open until its probe timeout.
			if (env.error === "bundled" || env.error === "queue_cleared" || env.error === "steered") {
				const replySid = env.sender_session || pending.target_session;
				if (replySid) {
					cancelPeerIdleTimer(peerIdleWakeStates.get(replySid), replySid, `response_${env.error}`);
				}
				ackOk(socket, env.msg_id);
				schedulePendingReplyCleanup(env.msg_id);
				return;
			}

			// Auto-deliver response as followUp so the LLM sees it without polling
			markPeerReplied(env.sender_session || pending.target_session, "response");
			const targetName = pending.target_name ?? "peer";
			const selfName = sanitizeComsName(identity?.name ?? "?");
			const senderName = sanitizeComsName(targetName);
			const responseHeader = formatComsResponseType(targetName, selfName, queuedMsgIds);
			let responseBody = formatComsResponseBody(env.response, env.error ?? null);
			const yourPending = Array.isArray(env.your_pending) ? env.your_pending : [];
			if (yourPending.length > 0) {
				responseBody += `\n\nPeer still has ${yourPending.length} of your messages queued:\n` +
					yourPending.filter((p: any) => p && typeof p === "object").map((p: any, i: number) => `  ${i + 1}. [${p.msg_id ?? "?"}] "${p.preview ?? ""}…"`).join("\n");
			}
			const summaryLine = extractSummaryLine(responseBody);
			const responseContent = formatComsResponseContent(targetName, responseBody, { error: env.error ?? null });
			try {
				sendTurnMessage(
					{
						customType: COMS_RESPONSE_CUSTOM_TYPE,
						content: responseContent,
						display: true,
						details: {
							msg_id: env.msg_id,
							header: responseHeader,
							sender: senderName,
							target: selfName,
							target_name: targetName,
							error: env.error ?? null,
							queued_msg_ids: queuedMsgIds,
							queuedMsgIds,
							summaryLine,
						},
					},
					formatComsResponseContent(targetName, "(no response)", { error: env.error ?? null }),
				);
			} catch { /* best-effort */ }

			// Clean up immediately since response was delivered
			schedulePendingReplyCleanup(env.msg_id);
		} else {
			if (
				env.error !== "bundled" &&
				env.error !== "queue_cleared" &&
				env.error !== "steered" &&
				!receivedReplyMsgIds.has(env.msg_id)
			) {
				markReceivedReplyMsgId(env.msg_id);
				const knownPeerCard = peerCards.get(env.sender_session);
				const verifiedSameProjectSender = Boolean(knownPeerCard || knownPeerSessions.has(env.sender_session));
				const senderName =
					knownPeerCard?.name ||
					knownPeerSessions.get(env.sender_session) ||
					(typeof env.sender_name === "string" && env.sender_name.trim()) ||
					env.sender_session;
				const recoveredOffline = env.fallback_delivery === true || env.buffered_offline === true;
				appendComsHistory({
					direction: "response_in",
					msg_id: env.msg_id,
					peer: senderName,
					...(identity?.project ? { peer_project: identity.project } : {}),
					preview: truncatePreview(typeof env.response === "string" ? env.response : JSON.stringify(env.response ?? "")),
					status: env.error
						? `error: ${env.error}`
						: recoveredOffline
							? "replied_offline_recovered"
							: "replied_orphan",
					error: env.error ?? null,
				});
				if (recoveredOffline && verifiedSameProjectSender) {
					const selfName = sanitizeComsName(identity?.name ?? "?");
					const queuedMsgIds: string[] = Array.isArray(env.queued_msg_ids)
						? env.queued_msg_ids.filter((id: unknown) => typeof id === "string")
						: [];
					const responseHeader = formatComsResponseType(senderName, selfName, queuedMsgIds);
					const responseBody = formatComsResponseBody(env.response, env.error ?? null);
					const summaryLine = extractSummaryLine(responseBody);
					log.info("coms_offline_reply_recovered", {
						msgId: env.msg_id,
						sender: senderName,
						fallback: env.fallback_delivery === true,
					});
					try {
						sendTurnMessage(
							{
								customType: COMS_RESPONSE_CUSTOM_TYPE,
								content: responseBody,
								display: true,
								details: {
									msg_id: env.msg_id,
									header: responseHeader,
									sender: sanitizeComsName(senderName),
									target: selfName,
									target_name: senderName,
									error: env.error ?? null,
									queued_msg_ids: queuedMsgIds,
									queuedMsgIds,
									summaryLine,
									recoveredOffline: true,
								},
							},
							"(no response)",
						);
					} catch { /* best-effort */ }
				} else {
					log.warn("orphan_response", env.msg_id);
				}
			} else {
				log.warn("orphan_response", env.msg_id);
			}
		}
		ackOk(socket, env.msg_id);
	}

	async function buildAgentCard(snapshot?: { workloadCounts?: PeerWorkloadCounts | null; tasksSummary?: TasksSummary | null; busy?: boolean }): Promise<AgentCard> {
		const ctx = isLiveExtensionCtx(currentCtx) ? currentCtx : null;
		const ident = identity;
		const pct = ctx ? Math.round(ctx.getContextUsage?.()?.percent ?? 0) : 0;
		log.debug("build_agent_card", { hasIdentity: !!ident });
		const workload = snapshot && snapshot.workloadCounts !== undefined ? null : ownWorkload();
		const workloadCounts = snapshot && snapshot.workloadCounts !== undefined ? snapshot.workloadCounts : (workload?.counts ?? null);
		const tasksSummary = snapshot && snapshot.tasksSummary !== undefined
			? snapshot.tasksSummary
			: workload
				? workload.tasksSummary
				: await readTaskSummary(currentCtx?.cwd ?? process.cwd(), currentCtx?.sessionManager?.getSessionId?.());
		const containerName = (process.env.PI_COMS_CONTAINER_NAME || "").trim() || null;
		const cardProvider = (typeof ctx?.model?.provider === "string" && ctx.model.provider.trim() ? ctx.model.provider.trim() : undefined) ?? ident?.provider;
		return {
			name: ident?.name ?? "unknown",
			purpose: ident?.purpose ?? "",
			...(cardProvider ? { provider: cardProvider } : {}),
			model: ctx?.model?.id ?? ident?.model ?? "unknown",
			color: ident?.color ?? "#36F9F6",
			context_used_pct: pct,
			queue_depth: getPendingInboundCount(),
			busy: snapshot?.busy ?? (processingInbound || isAgentBusy(ctx)),
			tasks_summary: tasksSummary,
			workload: workloadCounts,
			...(containerName ? { container: containerName } : {}),
		};
	}

	/** #1083: the drilldown answer, built from this peer's own state — never from files. The
	 *  payload is projected (no job output, no worker dirs); a peer whose sources are missing
	 *  answers `detail: null`, which the requester renders as `unknown` — not as `none active`. */
	function handleDescribe(socket: RpcSocketLike, env: DescribeEnvelope): void {
		const workload = ownWorkload();
		const detail = workload ? toDescribeDetail(workload.active) : null;
		log.debug("describe_in", { msgId: env.msg_id, answered: workload !== null, agents: detail?.agents.length, tasks: detail?.tasks.length, crons: detail?.crons.length });
		try {
			socket.write(JSON.stringify({ type: "describe_reply", msg_id: env.msg_id, detail }) + "\n");
		} catch {
			// ignore
		}
		try { socket.end(); } catch { /* ignore */ }
	}

	async function handlePing(socket: RpcSocketLike, env: PingEnvelope): Promise<void> {
		log.debug("handle_ping", { msgId: env.msg_id });
		const card = await buildAgentCard();
		const pong: Pong = { type: "pong", msg_id: env.msg_id, agent_card: card };
		try {
			socket.write(JSON.stringify(pong) + "\n");
		} catch {
			// ignore
		}
		try { socket.end(); } catch { /* ignore */ }
	}

	// ━━ task_update handler ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
	function handleTaskUpdate(socket: RpcSocketLike, env: TaskUpdateEnvelope): void {
		ackOk(socket, env.msg_id);
		log.debug("task_update_in", env.task_id, env.status, "from", env.sender_name);
		if (env.sender_session && peerIdleWakeStates.get(env.sender_session)?.timer) {
			evaluatePeerIdleWake(env.sender_session, { forceTaskCheck: true });
		}
	}

	// ━━ queue_manage handler ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
	// Only the message OWNER (sender_session match) can manage their messages.
	function handleQueueManage(socket: RpcSocketLike, env: QueueManageEnvelope): void {
		pruneQueueRecoveryPreviews();
		const action = env.action;
		let affected = 0;
		let error: string | null = null;

		/** Check if an inbound is eligible (pending, not processing, owned by sender). */
		const isOwned = (ib: InboundContext): boolean =>
			!ib.fulfilled
			&& !(currentInbound && ib.msg_id === currentInbound.msg_id)
			&& ib.sender_session === env.sender_session;

		/** Fulfill and remove a queued inbound, sending error response. */
		const dropInbound = (ib: InboundContext): void => {
			ib.fulfilled = true;
			inboundQueue.delete(ib.msg_id);
			if (identity) {
				sendEnvelope(ib.sender_endpoint, {
					type: "response", msg_id: ib.msg_id,
					sender_session: identity.coms_session_id, sender_endpoint: identity.endpoint,
					hops: 0, timestamp: nowIso(),
					response: null, error: "queue_cleared",
					queued_msg_ids: [],
				}).catch(() => { /* best-effort */ });
			}
		};

		if (action === "delete" && env.target_msg_id) {
			const preview = env.preview_id ? queueRecoveryPreviews.get(env.preview_id) : undefined;
			const ib = inboundQueue.get(env.target_msg_id);
			if (!env.preview_id) { error = "preview_required"; }
			else if (!preview || preview.targetSession !== env.sender_session || !preview.itemIds.includes(env.target_msg_id)) { error = "invalid_preview"; }
			else if (!ib) { error = "not_found"; }
			else if (!isOwned(ib)) { error = "not_owned"; }
			else { dropInbound(ib); queueRecoveryPreviews.delete(env.preview_id); affected++; }
		} else if (action === "edit" && env.target_msg_id && typeof env.new_content === "string") {
			const ib = inboundQueue.get(env.target_msg_id);
			if (!ib) { error = "not_found"; }
			else if (!isOwned(ib)) { error = "not_owned"; }
			else { ib.prompt = env.new_content; affected++; }
		} else if (action === "clear") {
			if (!env.preview_id) {
				error = "preview_required";
			} else {
				const storedPreview = queueRecoveryPreviews.get(env.preview_id);
				if (!storedPreview || storedPreview.targetSession !== env.sender_session) {
					error = "invalid_preview";
					try { socket.write(JSON.stringify({ type: "ack", msg_id: env.msg_id, affected, error }) + "\n"); socket.end(); } catch {}
					log.warn("recovery_clear_denied", { sender: env.sender_name, reason: error });
					return;
				}
				const items = [...inboundQueue.values()].filter(isOwned).map((ib, index): QueueRecoveryItem => ({
					id: ib.msg_id, sender: ib.sender_name, target: identity?.name ?? "local", queuedAt: ib.queued_at,
					position: index + 1, deliveryState: "queued",
				}));
				const outcome = clearLocalQueue(items, storedPreview.itemIds);
				if (outcome.outcome === "partial") {
					error = "preview_stale";
				} else {
					for (const item of outcome.cleared) {
						const inbound = inboundQueue.get(item.id);
						if (inbound && isOwned(inbound)) { dropInbound(inbound); affected++; }
					}
				}
				queueRecoveryPreviews.delete(env.preview_id);
			}
		} else if (action === "inspect") {
			const items = [...inboundQueue.values()].filter(isOwned).map((ib, index): QueueRecoveryItem => ({
				id: ib.msg_id, sender: ib.sender_name, target: identity?.name ?? "local", queuedAt: ib.queued_at,
				position: index + 1, deliveryState: "queued",
			}));
			const preview = buildQueuePreview("local", items, Date.now(), ulid());
			retainQueueRecoveryPreview(preview.previewId, env.sender_session, preview.items.map(item => item.id));
			try { socket.write(JSON.stringify({ type: "ack", msg_id: env.msg_id, affected: 0, error: null, preview }) + "\n"); socket.end(); } catch {}
			log.info("recovery_preview", { provider: "local", sender: env.sender_name, count: preview.items.length });
			return;
		} else if (action === "prioritize" && env.target_msg_id) {
			const ib = inboundQueue.get(env.target_msg_id);
			if (!ib) { error = "not_found"; }
			else if (!isOwned(ib)) { error = "not_owned"; }
			else {
				inboundQueue.delete(ib.msg_id);
				const entries = [...inboundQueue.entries()];
				inboundQueue.clear();
				inboundQueue.set(ib.msg_id, ib);
				for (const [k, v] of entries) inboundQueue.set(k, v);
				affected++;
			}
		} else {
			error = "invalid_action";
		}

		// Send ack with result — includes error and affected count
		try {
			socket.write(JSON.stringify({ type: "ack", msg_id: env.msg_id, affected, error }) + "\n");
			socket.end();
		} catch { /* ignore */ }

		maybeRefreshWidget();
		const recoveryLog = error === "preview_required" || error === "invalid_preview" || error === "preview_stale" ? log.warn : error ? log.error : log.info;
		recoveryLog("recovery_local_result", { action, affected, outcome: error ? "failure" : "success", error });
	}

	// ━━ task_manage handler — remote task operations from peers ━━━━━━━━━━━
	async function handleTaskManage(socket: RpcSocketLike, env: TaskManageEnvelope): Promise<void> {
		ackOk(socket, env.msg_id);
		let result: any = null;
		let error: string | null = null;

		try {
			const { createTask, getTask, listTasks, updateTask, deleteTask } = await loadPitasks();
			switch (env.action) {
				case "create":
					if (!env.sender_session) {
						error = "missing sender_session";
					} else if (env.subject) {
						const createdBy = {
							type: "coms" as const,
							origin: env.sender_name || "",
							session: env.sender_session,
							project: "",
						};
						const meta = {
							...(env.metadata && typeof env.metadata === "object" ? env.metadata : {}),
							...(env.sender_endpoint ? { sender_endpoint: env.sender_endpoint } : {}),
						};
						result = createTask(env.subject, env.description ?? "", createdBy, meta);
					} else {
						error = "missing subject";
					}
					break;
				case "get":
					if (env.task_id) result = getTask(env.task_id);
					else error = "missing task_id";
					break;
				case "list":
					result = listTasks();
					break;
				case "update":
					if (env.task_id && env.fields && typeof env.fields === "object" && !Array.isArray(env.fields)) {
						const t = getTask(env.task_id);
						if (!t) {
							error = `Task #${env.task_id} not found`;
						} else if (isPeerTaskCreator(t.createdBy, env.sender_session)) {
							const updateRes = updateTask(env.task_id, env.fields);
							const deletedByUpdate = env.fields.status === "deleted"
								&& Array.isArray(updateRes?.changedFields)
								&& updateRes.changedFields.includes("deleted");
							if (!updateRes?.task && !deletedByUpdate) {
								error = `Task #${env.task_id} not found`;
							} else {
								result = updateRes;
							}
						} else {
							error = "ownership_denied — can only update tasks you created";
						}
					} else error = "missing task_id or fields";
					break;
				case "delete":
					if (env.task_id) {
						const t = getTask(env.task_id);
						if (isPeerTaskCreator(t?.createdBy, env.sender_session)) {
							result = deleteTask(env.task_id);
						} else {
							error = "ownership_denied — can only delete tasks you created";
						}
					} else error = "missing task_id";
					break;
				default:
					error = `unknown action: ${env.action}`;
			}
		} catch (e: any) {
			error = e?.message ?? String(e);
		}

		// Send response back to sender
		if (identity) {
			try {
				await sendEnvelope(env.sender_endpoint, {
					type: "response",
					msg_id: env.msg_id,
					sender_session: identity.coms_session_id,
					sender_endpoint: identity.endpoint,
					hops: 0,
					timestamp: nowIso(),
					response: result,
					error,
					queued_msg_ids: [],
				});
			} catch { /* best-effort */ }
		}
		log.debug("task_manage", env.action, "from", env.sender_name, "error", error);
	}

	// ━━ tool_result: send task heartbeat to coms originator (#731) ━━━━━━━━
	pi.on("tool_result", async (event: any, ctx) => {
		if (!identity) return;
		const toolName = event?.toolName as string;
		if (toolName !== "TaskUpdate") return;
		const input = event?.input || {};
		const taskId = input.taskId as string;
		const newStatus = input.status as string;
		if (!taskId || !newStatus) return;

		// Look up the task to check if created by a coms peer
		try {
			const task = await getComsOriginTask(taskId);
			if (!task?.createdBy) return;
			const origin = task.createdBy;
			if (!origin.endpoint) return;

			const env: TaskUpdateEnvelope = {
				type: "task_update",
				msg_id: ulid(),
				sender_session: identity.coms_session_id,
				sender_endpoint: identity.endpoint,
				hops: 0,
				timestamp: nowIso(),
				task_id: taskId,
				subject: task.subject ?? "",
				status: newStatus,
				sender_name: identity.name,
			};
			await sendEnvelope(origin.endpoint, env);
			log.debug("task_update_out", taskId, newStatus, "to", origin.name);
		} catch { /* best-effort — don't block tool_result */ }
	});

	// ━━ task heartbeat keepalive timer ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
	let taskHeartbeatTimer: NodeJS.Timeout | null = null;

	// ━━ #924 §6: progress-signal timer ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
	let progressSignalTimer: NodeJS.Timeout | null = null;
	const PROGRESS_SIGNAL_INTERVAL_MS = 60_000;

	function resolveComsRecoverySessionKey(ctx?: ExtensionContext | null, fallbackSessionId?: string): string {
		const fromCtx = resolveBridgeSessionKey(ctx);
		if (fromCtx !== DEFAULT_BRIDGE_SESSION_KEY) return fromCtx;
		if (typeof fallbackSessionId === "string" && fallbackSessionId.trim()) return fallbackSessionId.trim();
		if (identity?.pi_session_id?.trim()) return identity.pi_session_id.trim();
		return DEFAULT_BRIDGE_SESSION_KEY;
	}

	function clearDeferredAsyncWatch(): void {
		if (deferredAsyncTimer) {
			try { clearInterval(deferredAsyncTimer); } catch { /* ignore */ }
			deferredAsyncTimer = null;
		}
		deferredAsyncInboundId = null;
		deferredAsyncCtx = null;
		deferredAsyncSessionKey = DEFAULT_BRIDGE_SESSION_KEY;
		deferredAsyncZeroSinceMs = null;
	}

	function armDeferredAsyncWatch(inbound: InboundContext, ctx: ExtensionContext, sessionKey: string): void {
		if (shuttingDown || !identity) return;
		const now = Date.now();
		inbound.deferredAsyncFirstAt ??= now;
		if (deferredAsyncTimer && deferredAsyncInboundId === inbound.msg_id) {
			deferredAsyncCtx = ctx;
			deferredAsyncSessionKey = sessionKey;
			deferredAsyncZeroSinceMs = null;
			return;
		}
		clearDeferredAsyncWatch();
		deferredAsyncInboundId = inbound.msg_id;
		deferredAsyncCtx = ctx;
		deferredAsyncSessionKey = sessionKey;
		deferredAsyncZeroSinceMs = null;
		deferredAsyncTimer = setInterval(() => {
			if (
				shuttingDown
				|| !identity
				|| !currentInbound
				|| !inboundDelivered
				|| finalizingInbound
				|| currentInbound.msg_id !== deferredAsyncInboundId
			) {
				clearDeferredAsyncWatch();
				return;
			}
			if (agentRunning || beforeAgentStartPending) {
				deferredAsyncZeroSinceMs = null;
				return;
			}
			const tickNow = Date.now();
			const maxDeferMs = options.asyncDeferMaxMs ?? Math.max(10_000, Math.floor(timeoutMs * 0.9));
			const elapsed = tickNow - (currentInbound.deferredAsyncFirstAt ?? tickNow);
			if (elapsed >= maxDeferMs) {
				const useCtx = deferredAsyncCtx ?? currentCtx;
				const msgId = currentInbound.msg_id;
				clearDeferredAsyncWatch();
				log.warn("deferred_async_max_timeout_finalize", msgId, "elapsedMs", elapsed, "maxDeferMs", maxDeferMs);
				if (useCtx) void finalizeCurrentInbound(useCtx);
				return;
			}
			const remaining = countRunningAsyncAgents(deferredAsyncSessionKey, currentInbound.asyncBaselineIds);
			if (remaining > 0) {
				deferredAsyncZeroSinceMs = null;
				return;
			}
			deferredAsyncZeroSinceMs ??= tickNow;
			if (tickNow - deferredAsyncZeroSinceMs >= ASYNC_DEFER_ZERO_GRACE_MS) {
				const useCtx = deferredAsyncCtx ?? currentCtx;
				const msgId = currentInbound.msg_id;
				clearDeferredAsyncWatch();
				log.warn("deferred_async_settled_without_turn_finalize", msgId);
				if (useCtx) void finalizeCurrentInbound(useCtx);
			}
		}, ASYNC_DEFER_POLL_MS);
		deferredAsyncTimer.unref?.();
	}

	function subscribeMalformedRecoveryAborted(sessionKey: string): void {
		if (unsubMalformedRecoveryAborted && recoverySessionKey === sessionKey) return;
		unsubMalformedRecoveryAborted?.();
		recoverySessionKey = sessionKey;
		unsubMalformedRecoveryAborted = onMalformedRecoveryAborted(() => {
			if (shuttingDown || !identity || !currentInbound || !inboundDelivered || finalizingInbound) return;
			if (deferredRecoveryInboundId !== currentInbound.msg_id) return;
			// Do not finalize prematurely if another recovery coordinator still has a retry pending (#1988).
			if (shouldDeferForMalformedRecovery(deferredRecoveryMessages, recoverySessionKey)) {
				log.debug("malformed_recovery_abort_still_deferred", currentInbound.msg_id);
				return;
			}
			const ctx = deferredRecoveryCtx ?? currentCtx;
			const assistantMsg = deferredRecoveryMessage;
			deferredRecoveryInboundId = null;
			deferredRecoveryCtx = null;
			deferredRecoveryMessage = undefined;
			deferredRecoveryMessages = undefined;
			if (!ctx) return;
			log.warn("malformed_recovery_aborted_finalize", currentInbound.msg_id);
			void finalizeCurrentInbound(ctx, assistantMsg);
		}, recoverySessionKey);
	}

	function getSelf(): ComsPeerSelf | null {
		if (!identity) return null;
		const origin = normalizeActivationOrigin(identity.origin);
		return {
			sessionId: identity.coms_session_id,
			name: identity.name,
			project: identity.project,
			endpoint: identity.endpoint,
			origin,
		};
	}

	// ━━ Peer startup ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
	async function restoreReloadQueue(
		reg: ComsRegistry,
		project: string,
		sessionId: string,
		isReload: boolean,
	): Promise<InboundContext[]> {
		let filePath: string;
		try {
			filePath = reg.reloadQueuePath(project, sessionId);
		} catch {
			return [];
		}
		disarmReloadQueueGuard(filePath);
		const payload = claimReloadQueueFile(filePath);
		if (!payload) return [];
		const expired = Date.now() > payload.expires_at_ms;
		const sessionMismatch = payload.session_id !== sessionId;
		const foreignOrphan = !isReload && payload.pid !== process.pid;
		if (expired || sessionMismatch || foreignOrphan) {
			log.warn("reload_queue_discarded_on_start", {
				sessionId,
				project,
				count: payload.items.length,
				expired,
				sessionMismatch,
				foreignOrphan,
			});
			await notifyClosedReloadItems(payload.session_id, payload.endpoint, payload.items, (ib) =>
				sendEnvelope(ib.sender_endpoint, {
					type: "response",
					msg_id: ib.msg_id,
					sender_session: payload.session_id,
					sender_endpoint: payload.endpoint,
					hops: 0,
					timestamp: nowIso(),
					response: null,
					error: "session_closed",
					queued_msg_ids: [],
				}),
			);
			return [];
		}
		const restored: InboundContext[] = [];
		for (const saved of payload.items) {
			if (!saved || typeof saved.msg_id !== "string" || typeof saved.sender_endpoint !== "string") continue;
			const nextAttempt = saved.wasInjected ? (saved.injectAttempt ?? 0) + 1 : (saved.injectAttempt ?? 0);
			if (saved.wasInjected && nextAttempt > 0) {
				rememberSupersededAttempt(saved.msg_id, nextAttempt);
			}
			restored.push({
				msg_id: saved.msg_id,
				hops: typeof saved.hops === "number" ? saved.hops : 0,
				sender_endpoint: saved.sender_endpoint,
				sender_session: saved.sender_session,
				sender_name: saved.sender_name,
				sender_cwd: saved.sender_cwd,
				prompt: saved.prompt,
				tasks: Array.isArray(saved.tasks) ? saved.tasks : null,
				conversation_id: saved.conversation_id ?? null,
				response_schema: saved.response_schema ?? null,
				queued_at: saved.queued_at || nowIso(),
				fulfilled: false,
				...(saved.priority ? { priority: true } : {}),
				...(saved.origin ? { origin: saved.origin } : {}),
				...(nextAttempt > 0 ? { injectAttempt: nextAttempt } : {}),
			});
		}
		log.info("reload_queue_restored", { sessionId, project, count: restored.length });
		return restored;
	}

	async function startPeer(ctx: ExtensionContext, startOptions?: ComsPeerStartOptions): Promise<ComsPeerSelf | null> {
		applyExtensionDefaults(import.meta.url, ctx);
		unsubMalformedRecoveryAborted?.();
		unsubMalformedRecoveryAborted = null;
		deferredRecoveryInboundId = null;
		deferredRecoveryCtx = null;
		deferredRecoveryMessage = undefined;
		deferredRecoveryMessages = undefined;
		recoverySessionKey = DEFAULT_BRIDGE_SESSION_KEY;
		if (reloadDrainTimer) { try { clearTimeout(reloadDrainTimer); } catch { /* ignore */ } reloadDrainTimer = null; }
		lastReloadHandoff = null;
		nonReloadStopReason = null;
		pendingSettledAction = null;
		lastTurnStopReason = null;
		currentCtx = ctx;
		sessionGeneration++;
		const startGen = sessionGeneration;
		shuttingDown = false;
		rpcShutdownPromise = null;
		finalizingInbound = false;
		agentRunning = false;
		beforeAgentStartPending = false;
		lastReportedBusy = false;
		peerCards.clear();
		welcomeShown = false;
		knownPeerSessions.clear();
		clearAllPeerIdleWakes("start");
		peerPiSessionIds.clear();
		peerTaskSnapshots.clear();
		peerTaskEventSeq.clear();
		delegatedPendingTasks.clear();
		peerTaskRefreshInFlight.clear();
		explicitlyKilledSessions.clear();
		explicitlyKilledNames.clear();
		unregisterHasBusyComsPeers?.();
		unregisterHasBusyComsPeers = null;
		busyPeersBridgeSessionKey = DEFAULT_BRIDGE_SESSION_KEY;
		identity = null;
		for (const unsub of wsHubRpcUnsubs.splice(0)) {
			try { unsub(); } catch { /* ignore */ }
		}
		try { wsHubPeerEventOff?.(); } catch { /* ignore */ }
		wsHubPeerEventOff = null;
		try { wsHubWelcomeOff?.(); } catch { /* ignore */ }
		wsHubWelcomeOff = null;
		if (wsHubClient && wsHubClientOwned) {
			try { wsHubClient.close(); } catch { /* ignore */ }
		}
		wsHubClient = null;
		wsHubClientOwned = false;
		wsHubActive = false;
		for (const unsub of wsHubClientChangedUnsubs.splice(0)) {
			try { unsub(); } catch { /* ignore */ }
		}
		rebindSharedWsHubClient = null;
		wsHubRebindRegisterPromise = null;

		// 1. Resolve identity from explicit start flags > CLI flags > frontmatter > defaults.
		const flags = readEffectiveCliFlags(startOptions?.flags);
		const fm = readFrontmatterFromArgv(process.argv);
		const project = flags.project || "default";
		const explicit = flags.explicit === true;
		const explicitWsOverride = Boolean(startOptions?.wsHubUrl || options.wsHubUrl);
		const startWsBridgeKey = resolveBridgeSessionKey(ctx);
		const sharedHubClient = !explicitWsOverride
			? await waitForPublishedWsHubClient(startWsBridgeKey, 12_000, ctx)
			: null;
		const comsSessionId =
			sharedHubClient?.getSessionId() ||
			(startOptions?.sessionId ?? options.sessionId ?? (globalThis as any).__piConfigSessionId) ||
			ulid();

		const defaultName = `agent-${comsSessionId.slice(-6)}`;
		const name = flags.name || fm.name || defaultName;
		const purpose = flags.purpose || fm.description || "";

		// Color: validate at every level; fall through invalid hex to next.
		// Order: --color CLI flag > frontmatter color > deterministic fallback.
		let color = fallbackColor(comsSessionId);
		if (fm.color && isValidHex(fm.color)) {
			color = fm.color;
		}
		if (flags.color && isValidHex(flags.color)) {
			color = flags.color;
		}

		const cwd = ctx.cwd || process.cwd();
		runtimeCwd = cwd;

		// Resolve coms settings from project settings (scoped to this runtime instance).
		const resolvedComsDir = options.comsDir || resolveComsDir(cwd);
		registry = new ComsRegistry(resolvedComsDir);
		maxHops = getSetting(cwd, "coms_max_hops");
		timeoutMs = getSetting(cwd, "coms_timeout_ms");
		const TASK_HEARTBEAT_MS: number = getSetting(cwd, "coms_task_heartbeat_ms") ?? 300_000;

		const provider = typeof ctx.model?.provider === "string" && ctx.model.provider.trim() ? ctx.model.provider.trim() : undefined;
		const model = ctx.model?.id ?? "unknown";
		const piSessionId = resolveOwnPiSessionId(ctx);
		const taskStorePath = resolveOwnTaskStorePath(piSessionId, cwd);
		/** Which entry point activated coms: `coms_start`, `/coms start`, `pi --coms`, or `coms_auto_start`. */
		const activationOrigin = normalizeActivationOrigin(startOptions?.origin);
		const containerName = (process.env.PI_COMS_CONTAINER_NAME || "").trim() || undefined;
		const hostPidParsed = Number.parseInt((process.env.PI_COMS_HOST_PID || "").trim(), 10);
		const hostPid = Number.isInteger(hostPidParsed) && hostPidParsed > 0 ? hostPidParsed : undefined;
		const instanceId = (process.env.PI_COMS_INSTANCE_ID || "").trim() || undefined;
		const effectivePid = hostPid ?? (containerName ? 0 : process.pid);

		// pi-ws-server is the sole COMS transport and presence store (zero UDS/file fallback).
		const endpoint = `${WS_HUB_ENDPOINT_PREFIX}${comsSessionId}`;
		const normalizedPurpose = purpose;
		let pendingWsHubEvents: Array<{ event: string; payload: any }> = [];
		let onWsHubPeerEventReady: ((event: string, payload: any) => void) | null = null;
		let pendingWsHubTaskEvents: Array<{ event: string; payload: any; sessionId?: string }> = [];
		let onWsHubTaskEventReady: ((event: string, payload: any, sessionId?: string) => void) | null = null;
		let onWsHubReboundRefresh: ((targetClient: WsHubClient, rebindGen: number) => void) | null = null;

		let candidateHubClient: WsHubClient | null = null;
		let ownedHubClient = false;
		let wsHubUrlLabel = "shared-ws-hub";
		let ownedAuthError: WsHubHttpAuthError | null = null;
		let rejectOwnedAuth: ((err: WsHubHttpAuthError) => void) | null = null;

		if (sharedHubClient) {
			candidateHubClient = sharedHubClient;
			ownedHubClient = false;
		} else {
			const explicitUrl = startOptions?.wsHubUrl ?? options.wsHubUrl;
			const explicitToken = startOptions?.wsHubToken ?? options.wsHubToken;
			const remoteCfg =
				!explicitUrl && !process.env.PI_WS_URL?.trim() && !process.env.PI_WS_HOST?.trim()
					? getRemoteHubConfig(cwd)
					: null;
			const wsTarget = resolveWsHubConnection({
				wsHubUrl: explicitUrl ?? remoteCfg?.url,
				wsHubToken: explicitToken ?? (remoteCfg?.token || undefined),
			});
			let wsTargetHealthy = false;
			if (wsTarget) {
				wsTargetHealthy = await probeWsHubHealth(wsTarget.httpBaseUrl);
				if (!wsTargetHealthy && (startOptions?.reload || wsTarget.explicit)) {
					for (let attempt = 0; attempt < 3 && !wsTargetHealthy; attempt++) {
						await new Promise<void>((r) => setTimeout(r, 400));
						wsTargetHealthy = await probeWsHubHealth(wsTarget.httpBaseUrl);
					}
				}
			}
			if (wsTarget && wsTargetHealthy) {
				wsHubUrlLabel = wsTarget.wsPeerUrl;
				ownedHubClient = true;
				candidateHubClient = createWsHubClient({
					url: wsTarget.wsPeerUrl,
					token: wsTarget.token,
					onAuthRevoked: (info) => {
						const authErr = new WsHubHttpAuthError(info.statusCode ?? 401, info.reason);
						ownedAuthError = authErr;
						rejectOwnedAuth?.(authErr);
					},
					hello: {
						sessionId: comsSessionId,
						project,
						cwd,
						cname: name,
						purpose,
						machine: containerName || os.hostname(),
						backend: containerName ? "podman" : "native",
						supervised: process.env.PI_COMS_SUPERVISED_PEER === "1",
						pid: effectivePid > 0 ? effectivePid : process.pid,
						model,
						capabilities: ["session", "coms"],
					},
					reconnect: true,
				});
			}
		}

		if (candidateHubClient) {
			const client = candidateHubClient;
			const hubEndpoint = `${WS_HUB_ENDPOINT_PREFIX}${comsSessionId}`;
			let localWelcomeOff: (() => void) | null = null;

			// Wire incoming COMS RPC handlers + event listeners onto a WsHubClient (reused on shared-client rebind)
			// so durably queued messages flushed on welcome/register are handled immediately.
			const attachWsHubHandlers = (
				targetClient: WsHubClient,
			): { rpcUnsubs: Array<() => void>; peerEventOff: () => void } => {
				const rpcUnsubs: Array<() => void> = [];

				rpcUnsubs.push(targetClient.handleRpc("coms", "deliver", async (params) => {
				const p = (params ?? {}) as Record<string, unknown>;
				const env: PromptEnvelope = {
					type: "prompt",
					msg_id: String(p.msg_id ?? ulid()),
					sender_session: String(p.sender_session ?? ""),
					sender_endpoint: String(p.sender_endpoint ?? `${WS_HUB_ENDPOINT_PREFIX}${String(p.sender_session ?? "")}`),
					sender_name: String(p.sender_name ?? "peer"),
					sender_cwd: String(p.sender_cwd ?? ""),
					hops: typeof p.hops === "number" ? p.hops : 0,
					timestamp: typeof p.timestamp === "string" ? p.timestamp : nowIso(),
					prompt: typeof p.prompt === "string" ? p.prompt : "",
					conversation_id: (p.conversation_id as string | null | undefined) ?? null,
					response_schema: (p.response_schema as object | null | undefined) ?? null,
					tasks: Array.isArray(p.tasks) ? (p.tasks as Array<{ subject: string; description: string }>) : null,
					...(p.priority === true ? { priority: true } : {}),
					...(p.steer === true ? { steer: true } : {}),
					origin: inboundOrigin(p),
				};
				const sink = createRpcSocketAdapter();
				handlePrompt(sink.socket, env);
				const ack = await sink.result;
				if (ack?.type === "nack") throw new Error(ack.error || "nack");
				return {
					ok: true,
					steered: ack?.steered === true,
					...(ack?.deduplicated === true ? { deduplicated: true } : {}),
					queue_depth: getPendingInboundCount(),
				};
			}));

			rpcUnsubs.push(targetClient.handleRpc("coms", "reply", async (params) => {
				const p = (params ?? {}) as Record<string, unknown>;
				const env: ResponseEnvelope = {
					type: "response",
					msg_id: String(p.msg_id ?? ""),
					sender_session: String(p.sender_session ?? ""),
					sender_endpoint: String(p.sender_endpoint ?? `${WS_HUB_ENDPOINT_PREFIX}${String(p.sender_session ?? "")}`),
					...(typeof p.sender_name === "string" ? { sender_name: p.sender_name } : {}),
					...(typeof p.project === "string" ? { project: p.project } : {}),
					...(p.buffered_offline === true ? { buffered_offline: true } : {}),
					...(p.fallback_delivery === true ? { fallback_delivery: true } : {}),
					...(typeof p.original_target_session === "string" ? { original_target_session: p.original_target_session } : {}),
					hops: 0,
					timestamp: typeof p.timestamp === "string" ? p.timestamp : nowIso(),
					response: p.response ?? null,
					error: typeof p.error === "string" ? p.error : null,
					queued_msg_ids: Array.isArray(p.queued_msg_ids) ? (p.queued_msg_ids as string[]) : undefined,
					your_pending: Array.isArray(p.your_pending) ? (p.your_pending as Array<{ msg_id: string; preview: string }>) : undefined,
				};
				const sink = createRpcSocketAdapter();
				handleResponse(sink.socket, env);
				const ack = await sink.result;
				if (ack?.type === "nack") throw new Error(ack.error || "nack");
				return { ok: true };
			}));

			rpcUnsubs.push(targetClient.handleRpc("coms", "progress", async (params) => {
				const p = (params ?? {}) as Record<string, unknown>;
				const env: ProgressEnvelope = {
					type: "progress",
					msg_id: String(p.msg_id ?? ""),
					sender_session: String(p.sender_session ?? ""),
					sender_endpoint: String(p.sender_endpoint ?? ""),
					hops: 0,
					timestamp: typeof p.timestamp === "string" ? p.timestamp : nowIso(),
					note: typeof p.note === "string" ? p.note : "",
					sender_name: typeof p.sender_name === "string" ? p.sender_name : "peer",
				};
				const sink = createRpcSocketAdapter();
				handleProgress(sink.socket, env);
				await sink.result;
				return { ok: true };
			}));

			rpcUnsubs.push(targetClient.handleRpc("coms", "queue_manage", async (params) => {
				const p = (params ?? {}) as Record<string, unknown>;
				const env: QueueManageEnvelope = {
					type: "queue_manage",
					msg_id: String(p.msg_id ?? ulid()),
					sender_session: String(p.sender_session ?? ""),
					sender_endpoint: String(p.sender_endpoint ?? ""),
					hops: 0,
					timestamp: typeof p.timestamp === "string" ? p.timestamp : nowIso(),
					action: (p.action as QueueManageEnvelope["action"]) ?? "inspect",
					target_msg_id: typeof p.target_msg_id === "string" ? p.target_msg_id : undefined,
					new_content: typeof p.new_content === "string" ? p.new_content : undefined,
					preview_id: typeof p.preview_id === "string" ? p.preview_id : undefined,
					sender_name: typeof p.sender_name === "string" ? p.sender_name : "peer",
				};
				const sink = createRpcSocketAdapter();
				handleQueueManage(sink.socket, env);
				return await sink.result;
			}));

			rpcUnsubs.push(targetClient.handleRpc("coms", "ping", async (params) => {
				const p = (params ?? {}) as Record<string, unknown>;
				const env: PingEnvelope = {
					type: "ping",
					msg_id: String(p.msg_id ?? ulid()),
					sender_session: String(p.sender_session ?? ""),
					sender_endpoint: String(p.sender_endpoint ?? ""),
					hops: 0,
					timestamp: nowIso(),
				};
				const sink = createRpcSocketAdapter();
				await handlePing(sink.socket, env);
				return await sink.result;
			}));

			rpcUnsubs.push(targetClient.handleRpc("coms", "describe", async (params) => {
				const p = (params ?? {}) as Record<string, unknown>;
				const env: DescribeEnvelope = {
					type: "describe",
					msg_id: String(p.msg_id ?? ulid()),
					sender_session: String(p.sender_session ?? ""),
					sender_endpoint: String(p.sender_endpoint ?? ""),
					hops: 0,
					timestamp: nowIso(),
				};
				const sink = createRpcSocketAdapter();
				handleDescribe(sink.socket, env);
				return await sink.result;
			}));

			rpcUnsubs.push(targetClient.handleRpc("coms", "shutdown", async (params) => {
				const p = (params ?? {}) as Record<string, unknown>;
				const env: ShutdownEnvelope = {
					type: "shutdown",
					msg_id: String(p.msg_id ?? ulid()),
					sender_session: String(p.sender_session ?? "supervisor"),
					sender_endpoint: "",
					hops: 0,
					timestamp: typeof p.timestamp === "string" ? p.timestamp : nowIso(),
					reason: typeof p.reason === "string" ? p.reason : undefined,
					shutdown_token: typeof p.shutdown_token === "string" ? p.shutdown_token : undefined,
				};
				const sink = createRpcSocketAdapter();
				handleShutdown(sink.socket, env);
				const ack = await sink.result;
				if (ack?.type === "nack") throw new Error(ack.error || "nack");
				return ack;
			}));

			rpcUnsubs.push(targetClient.handleRpc("coms", "task_update", async (params) => {
				const p = (params ?? {}) as Record<string, unknown>;
				const env: TaskUpdateEnvelope = {
					type: "task_update",
					msg_id: String(p.msg_id ?? ulid()),
					sender_session: String(p.sender_session ?? ""),
					sender_endpoint: String(p.sender_endpoint ?? ""),
					hops: 0,
					timestamp: typeof p.timestamp === "string" ? p.timestamp : nowIso(),
					task_id: String(p.task_id ?? ""),
					subject: String(p.subject ?? ""),
					status: String(p.status ?? ""),
					sender_name: String(p.sender_name ?? "peer"),
				};
				const sink = createRpcSocketAdapter();
				handleTaskUpdate(sink.socket, env);
				return await sink.result;
			}));

			rpcUnsubs.push(targetClient.handleRpc("coms", "task_manage", async (params) => {
				const p = (params ?? {}) as Record<string, unknown>;
				const env: TaskManageEnvelope = {
					type: "task_manage",
					msg_id: String(p.msg_id ?? ulid()),
					sender_session: String(p.sender_session ?? ""),
					sender_endpoint: String(p.sender_endpoint ?? `${WS_HUB_ENDPOINT_PREFIX}${String(p.sender_session ?? "")}`),
					hops: 0,
					timestamp: typeof p.timestamp === "string" ? p.timestamp : nowIso(),
					action: (p.action as TaskManageEnvelope["action"]) ?? "list",
					sender_name: String(p.sender_name ?? "peer"),
					subject: typeof p.subject === "string" ? p.subject : undefined,
					description: typeof p.description === "string" ? p.description : undefined,
					metadata: (p.metadata as Record<string, any> | undefined) ?? undefined,
					task_id: typeof p.task_id === "string" ? p.task_id : undefined,
					fields: p.fields,
				};
				const sink = createRpcSocketAdapter();
				await handleTaskManage(sink.socket, env);
				return await sink.result;
			}));

			const peerEventOff = targetClient.onEvent((ev) => {
				if (ev.domain === "task") {
					if (onWsHubTaskEventReady) {
						onWsHubTaskEventReady(ev.event, ev.payload, ev.sessionId);
					} else {
						pendingWsHubTaskEvents.push({ event: ev.event, payload: ev.payload, sessionId: ev.sessionId });
					}
					return;
				}
				if (ev.domain !== "coms") return;
				try {
					options.onCoordinationEvent?.(ev.event, ev.payload);
				} catch { /* ignore observer errors */ }
				if (onWsHubPeerEventReady) {
					onWsHubPeerEventReady(ev.event, ev.payload);
				} else {
					pendingWsHubEvents.push({ event: ev.event, payload: ev.payload });
				}
			});

				return { rpcUnsubs, peerEventOff };
			};

			const initialAttached = attachWsHubHandlers(client);
			const localRpcUnsubs = initialAttached.rpcUnsubs;
			let localPeerEventOff: (() => void) | null = initialAttached.peerEventOff;

			const startedAtIso = nowIso();
			const remoteWorkspace = (process.env.PI_REMOTE_WORKSPACE || "").trim() || undefined;
			const remoteSourceCwd = (process.env.PI_REMOTE_SOURCE_CWD || "").trim() || undefined;
			const podmanImage = (process.env.PI_COMS_PODMAN_IMAGE || "").trim() || undefined;
			const registerPayload = (regOpts?: { includeLiveBusy?: boolean }) => {
				const workload = ownWorkload();
				const busyNow = processingInbound || isAgentBusy(currentCtx);
				const ctxPct = Math.round(currentCtx?.getContextUsage?.()?.percent ?? 0);
				const queueDepth = getPendingInboundCount();
				return {
					coms_session_id: comsSessionId,
					name: identity?.name ?? name,
					project,
					purpose: identity?.purpose ?? normalizedPurpose,
					...(provider ? { provider } : {}),
					model: currentCtx?.model?.id ?? model,
					color,
					pid: effectivePid,
					endpoint: hubEndpoint,
					cwd,
					started_at: startedAtIso,
					explicit,
					pi_session_id: piSessionId,
					task_store_path: taskStorePath,
					origin: activationOrigin,
					...(containerName ? { container: containerName } : {}),
					...(hostPid ? { host_pid: hostPid } : {}),
					...(instanceId ? { instance_id: instanceId } : {}),
					supervised: process.env.PI_COMS_SUPERVISED_PEER === "1",
					...(process.env.PI_COMS_SHUTDOWN_TOKEN ? { shutdown_token: process.env.PI_COMS_SHUTDOWN_TOKEN } : {}),
					...(remoteWorkspace ? { remote_workspace: remoteWorkspace } : {}),
					...(remoteSourceCwd ? { source_cwd: remoteSourceCwd } : {}),
					...(podmanImage ? { image: podmanImage } : {}),
					...(regOpts?.includeLiveBusy ? { busy: busyNow } : {}),
					context_used_pct: ctxPct,
					queue_depth: queueDepth,
					...(workload ? { workload: workload.counts, tasks_summary: workload.tasksSummary } : {}),
				};
			};

			const detachCurrentWsHubClientHandlers = (): void => {
				for (const unsub of wsHubRpcUnsubs.splice(0)) {
					try { unsub(); } catch { /* ignore */ }
				}
				if (wsHubWelcomeOff) {
					try { wsHubWelcomeOff(); } catch { /* ignore */ }
					wsHubWelcomeOff = null;
				}
				if (wsHubPeerEventOff) {
					try { wsHubPeerEventOff(); } catch { /* ignore */ }
					wsHubPeerEventOff = null;
				}
			};

			const registerOnWsHubClient = (targetClient: WsHubClient): Promise<void> => {
				if (shuttingDown || wsHubClient !== targetClient || sessionGeneration !== startGen) {
					return Promise.resolve();
				}
				const regRebindGen = wsHubRebindGeneration;
				targetClient.addCapabilities(["coms"]);
				const busyNow = processingInbound || isAgentBusy(currentCtx);
				const currentName = identity?.name ?? name;
				const currentPurpose = identity?.purpose ?? normalizedPurpose;
				targetClient.updateSession({
					cname: currentName,
					...(currentPurpose ? { purpose: currentPurpose } : {}),
					status: busyNow ? "working" : "idle",
				});
				const rpcOp = targetClient.rpc("coms", "register", registerPayload({ includeLiveBusy: true }));
				const readyGate = rpcOp.then(() => undefined, () => undefined);
				wsHubRebindRegisterPromise = readyGate;
				void readyGate.finally(() => {
					if (wsHubRebindRegisterPromise === readyGate) {
						wsHubRebindRegisterPromise = null;
					}
				});
				return rpcOp
					.then(() => {
						if (
							shuttingDown ||
							wsHubClient !== targetClient ||
							sessionGeneration !== startGen ||
							wsHubRebindGeneration !== regRebindGen
						) {
							return;
						}
						writeLiveRegistry();
						maybeRefreshWidget();
						onWsHubReboundRefresh?.(targetClient, regRebindGen);
						return flushOutboxIfConnected();
					})
					.catch((err) => {
						log.warn("ws_hub_reregister_failed", err instanceof Error ? err.message : String(err));
					});
			};

			const rebindSharedClient = (nextClient: WsHubClient | null): void => {
				if (shuttingDown || wsHubClientOwned || !wsHubActive || sessionGeneration !== startGen) return;
				if (nextClient === wsHubClient) return;
				if (nextClient) {
					const nextSid = nextClient.getSessionId()?.trim();
					if (nextSid && nextSid !== comsSessionId) {
						log.debug("coms_ws_hub_rebind_ignored_session_mismatch", {
							expectedSessionId: comsSessionId,
							receivedSessionId: nextSid,
						});
						return;
					}
				}
				const previousClient = wsHubClient;
				detachCurrentWsHubClientHandlers();
				wsHubRebindGeneration++;
				wsHubRebindRegisterPromise = null;
				wsHubClient = nextClient;
				if (!nextClient) {
					log.info("coms_ws_hub_shared_client_detached", {
						sessionId: identity?.coms_session_id ?? comsSessionId,
						name: identity?.name ?? name,
						hadPrevious: Boolean(previousClient),
					});
					return;
				}
				const attached = attachWsHubHandlers(nextClient);
				wsHubRpcUnsubs = attached.rpcUnsubs;
				wsHubPeerEventOff = attached.peerEventOff;
				wsHubWelcomeOff = nextClient.onWelcome(() => {
					void registerOnWsHubClient(nextClient);
				});
				log.info("coms_ws_hub_shared_client_rebound", {
					sessionId: identity?.coms_session_id ?? comsSessionId,
					name: identity?.name ?? name,
					purpose: identity?.purpose ?? normalizedPurpose,
					connected: nextClient.isConnected(),
					replacedPrevious: Boolean(previousClient),
				});
				if (nextClient.isConnected()) {
					void registerOnWsHubClient(nextClient);
				}
			};

			const handleReconnectWelcome = () => {
				void registerOnWsHubClient(client);
			};

			let initialWelcomeDone = !ownedHubClient && client.isConnected();
			const firstWelcome = initialWelcomeDone
				? Promise.resolve()
				: new Promise<void>((resolve, reject) => {
					if (ownedAuthError) {
						reject(ownedAuthError);
						return;
					}
					const timer = setTimeout(() => {
						rejectOwnedAuth = null;
						reject(new Error("pi-ws-server welcome timeout"));
					}, 4_000);
					rejectOwnedAuth = (authErr: WsHubHttpAuthError) => {
						clearTimeout(timer);
						rejectOwnedAuth = null;
						reject(authErr);
					};
					localWelcomeOff = client.onWelcome(() => {
						if (!initialWelcomeDone) {
							initialWelcomeDone = true;
							clearTimeout(timer);
							rejectOwnedAuth = null;
							resolve();
							return;
						}
						handleReconnectWelcome();
					});
				});

			if (initialWelcomeDone) {
				localWelcomeOff = client.onWelcome(() => {
					handleReconnectWelcome();
				});
			}

			if (ownedHubClient) {
				client.connect();
			}
			let connectedToHub = false;
			try {
				await firstWelcome;
				client.addCapabilities(["coms"]);
				client.updateSession({ cname: name, ...(purpose ? { purpose } : {}) });
				await client.rpc("coms", "register", registerPayload());
				connectedToHub = true;
			} catch (err: any) {
				for (const unsub of localRpcUnsubs.splice(0)) {
					try { unsub(); } catch { /* ignore */ }
				}
				localPeerEventOff?.();
				localPeerEventOff = null;
				localWelcomeOff?.();
				localWelcomeOff = null;
				if (ownedHubClient) {
					client.close();
				}
				if (err instanceof WsHubHttpAuthError) {
					log.error("coms_ws_hub_auth_rejected", {
						url: wsHubUrlLabel,
						status: err.status,
						error: err.serverError,
					});
					ctx.ui?.notify?.(`📡 coms: ${err.message}`, "error");
					throw err;
				}
				if (err?.code === "unauthorized") {
					const authErr = new WsHubHttpAuthError(403, err instanceof Error ? err.message : String(err));
					log.error("coms_ws_hub_auth_rejected", {
						url: wsHubUrlLabel,
						status: authErr.status,
						error: authErr.serverError,
					});
					ctx.ui?.notify?.(`📡 coms: ${authErr.message}`, "error");
					throw authErr;
				}
				if (err?.code === "name_taken") {
					throw new Error(
						`name "${name}" is already taken by a live peer. ` +
						`Use --cname to pick a different name, or stop the other peer first.`,
					);
				}
				log.error("coms_ws_hub_connect_failed", {
					url: wsHubUrlLabel,
					shared: !ownedHubClient,
					error: err instanceof Error ? err.message : String(err),
				});
			}

			if (connectedToHub) {
				wsHubClient = client;
				wsHubClientOwned = ownedHubClient;
				wsHubRpcUnsubs = localRpcUnsubs;
				wsHubPeerEventOff = localPeerEventOff;
				wsHubWelcomeOff = localWelcomeOff;
				wsHubActive = true;
				if (!ownedHubClient) {
					rebindSharedWsHubClient = rebindSharedClient;
					const subscribedKeys = new Set<string>([startWsBridgeKey]);
					if (startWsBridgeKey !== DEFAULT_BRIDGE_SESSION_KEY && !publishedWsHubClient(startWsBridgeKey)) {
						subscribedKeys.add(DEFAULT_BRIDGE_SESSION_KEY);
					}
					for (const key of subscribedKeys) {
						wsHubClientChangedUnsubs.push(
							onWsHubClientChanged((nextClient) => {
								rebindSharedClient(nextClient);
							}, key),
						);
					}
					const onClientEvent = (data: unknown) => {
						if (!data || typeof data !== "object") return;
						const payload = data as { client?: WsHubClient | null; sessionKey?: string; sessionId?: string };
						const eventKey =
							typeof payload.sessionKey === "string" && payload.sessionKey.trim()
								? payload.sessionKey.trim()
								: typeof payload.sessionId === "string" && payload.sessionId.trim()
									? payload.sessionId.trim()
									: "";
						if (!eventKey || !subscribedKeys.has(eventKey)) {
							return;
						}
						rebindSharedClient(payload.client ?? null);
					};
					try {
						const offChanged = pi.events?.on?.("ws-hub:client-changed", onClientEvent);
						if (typeof offChanged === "function") wsHubClientChangedUnsubs.push(offChanged);
						const offReady = pi.events?.on?.("ws-hub:client-ready", onClientEvent);
						if (typeof offReady === "function") wsHubClientChangedUnsubs.push(offReady);
						const offConnected = pi.events?.on?.("ws-hub:connected", onClientEvent);
						if (typeof offConnected === "function") wsHubClientChangedUnsubs.push(offConnected);
					} catch (err) {
						log.debug("coms_ws_hub_client_event_subscribe_failed", {
							error: err instanceof Error ? err.message : String(err),
						});
					}
				}
				log.info("coms_ws_hub_connected", {
					sessionId: comsSessionId,
					name,
					project,
					url: wsHubUrlLabel,
					shared: !ownedHubClient,
				});
				void flushOutboxIfConnected();
			}
		}

		if (!wsHubActive) {
			const msg = "pi-ws-server is not running — run /pi-ws start";
			log.error("coms_ws_hub_unavailable", { project, name, url: wsHubUrlLabel });
			ctx.ui?.notify?.(`📡 coms: ${msg}`, "error");
			throw new Error(msg);
		}

		identity = {
			coms_session_id: comsSessionId,
			name,
			purpose: normalizedPurpose,
			color,
			project,
			explicit,
			cwd,
			...(provider ? { provider } : {}),
			model,
			endpoint,
			pi_session_id: piSessionId,
			task_store_path: taskStorePath,
			origin: activationOrigin,
		};
		if (registerSignalHandlers && !signalsBound) {
			process.on("SIGINT", handleSigint);
			process.on("SIGTERM", handleSigterm);
			signalsBound = true;
		}

		// 5. Audit log: boot.
		setLogFilePrefix("coms", identity.name);
		try { pi.events.emit("pidash:coms-identity", { name: identity.name, purpose: identity.purpose || "", project: identity.project || "" }); } catch {}
		log.info("boot", name, project);

		// 6. Surface presence in the UI + install the live pool widget.
		registerPoolVisibilityListeners();
		deferredRecoveryInboundId = null;
		deferredRecoveryCtx = null;
		deferredRecoveryMessage = undefined;
		deferredRecoveryMessages = undefined;
		clearDeferredAsyncWatch();
		const startBridgeKey = resolveComsRecoverySessionKey(ctx, piSessionId);
		subscribeMalformedRecoveryAborted(startBridgeKey);
		syncHasBusyComsPeersBridge(startBridgeKey);
		try {
			ctx.ui.setStatus("coms", `📡 ${name}@${project}`);
			installPoolWidget(ctx);
			ctx.ui.notify(
				`📡 coms ready · ${name}@${project} · ${project} pool`,
				"info",
			);
		} catch {
			// hasUI may be false in some contexts — non-fatal.
		}

		// 7. Start timers (skip in one-shot modes).
		if (isLiveExtensionCtx(ctx) && ctx.mode !== "print" && ctx.mode !== "json") {

		// Seed peerCards from pi-ws-server.
		const existingPeers: RegistryEntry[] = await listWsHubPeers(project);
		const bootWakeEntries: RegistryEntry[] = [];
		for (const entry of existingPeers) {
			if (entry.coms_session_id === identity.coms_session_id) continue;
			if (entry.explicit) continue;
			peerCards.set(entry.coms_session_id, {
				name: entry.name,
				endpoint: entry.endpoint,
				purpose: entry.purpose,
				model: entry.model,
				color: entry.color,
				context_used_pct: entry.context_used_pct ?? 0,
				queue_depth: entry.queue_depth ?? 0,
				busy: entry.busy ?? false,
				tasks_summary: null,
				staleCount: 0,
				workload: entry.workload ?? null,
				container: typeof entry.container === "string" && entry.container.trim() ? entry.container.trim() : null,
				remote: entry.remote === true,
				machine: typeof entry.machine === "string" && entry.machine.trim() ? entry.machine.trim() : null,
			});
			knownPeerSessions.set(entry.coms_session_id, entry.name);
			const seededPiSid =
				typeof entry.pi_session_id === "string" && entry.pi_session_id.trim()
					? entry.pi_session_id.trim()
					: entry.coms_session_id;
			peerPiSessionIds.set(entry.coms_session_id, seededPiSid);
			if (!peerTaskSnapshots.has(entry.coms_session_id)) {
				void refreshPeerTasksFromHub(entry.coms_session_id).then((tasks) => {
					if (tasks !== null && !shuttingDown && sessionGeneration === startGen) {
						evaluatePeerIdleWake(entry.coms_session_id, { skipFetch: true });
					}
				});
			}
			evaluatePeerIdleWake(entry.coms_session_id);
			if (!shuttingDown && consumePendingSpawnedPeer(project, entry.name, entry.instance_id)) {
				bootWakeEntries.push(entry);
			}
		}
		log.info("boot_seed", "peers", peerCards.size);
		if (peerCards.size > 0) {
			maybeRefreshWidget();
		}

		// Show welcome if peers found — reusable so the FIRST peer (who booted
		// with no peers) still gets it retroactively when a peer later joins.
		const showWelcomeIfNeeded = () => {
			if (welcomeShown || !identity) return;
			welcomeShown = true;
			const peerList = peerCards.size > 0
				? [...peerCards.values()]
					.map((card) => {
						const badge = formatRemotePeerBadge(card);
						return `● ${card.name}${badge ? ` ${badge}` : ""} (${card.model})${card.purpose ? ` — ${card.purpose}` : ""}`;
					})
					.join("\n")
				: "(none in this project yet — use coms_peers(project=\"*\") for other projects)";
			const headless = isHeadlessOrSupervisedPeer(currentCtx ?? ctx);
			const headlessLine = headless ? `\n- ${HEADLESS_PEER_ASK_USER_GUIDANCE}` : "";
			const welcomeMsg = `📡 Connected to coms · You are "${identity.name}" on project "${identity.project}"

## How to reply
- Your assistant text IS your reply — auto-captured when your turn ends (do not call coms_send to reply).
- When prompted with tasks, check TaskList, work in order with TaskUpdate, and report completion when done.${headlessLine}

## Connected peers
${peerList}
Do not respond to this message.`;

			// Seed knownPeerSessions for every current peer so the retroactive
			// welcome does not also trigger duplicate "peer joined" cards.
			for (const [sid, card] of peerCards) knownPeerSessions.set(sid, card.name);

			log.info("welcome_shown", { peers: peerCards.size, headless });
			try {
				pi.sendMessage({
					customType: "coms-welcome",
					content: welcomeMsg,
					display: true,
				}, { triggerTurn: false });
			} catch {}
		};

		// Show welcome if peers found on boot
		showWelcomeIfNeeded();
		if (!shuttingDown) {
			for (const entry of bootWakeEntries) {
				emitPeerJoinedNotification(entry, project, true);
			}
			syncPendingCrossProjectSpawns(project);
		}

		const upsertPeerFromEntry = (entry: RegistryEntry, opts: { refreshOnUpdate: boolean; requireEndpoint: boolean }): void => {
			if (!entry || typeof entry.coms_session_id !== "string" || !entry.coms_session_id) return;
			if (typeof entry.name !== "string" || !entry.name) return;
			if (opts.requireEndpoint && (typeof entry.endpoint !== "string" || !entry.endpoint)) return;
			const resolvedPiSid =
				typeof entry.pi_session_id === "string" && entry.pi_session_id.trim()
					? entry.pi_session_id.trim()
					: entry.coms_session_id;
			peerPiSessionIds.set(entry.coms_session_id, resolvedPiSid);
			if (peerCards.has(entry.coms_session_id)) {
				const existing = peerCards.get(entry.coms_session_id)!;
				existing.name = entry.name || existing.name;
				existing.purpose = entry.purpose ?? existing.purpose;
				existing.color = entry.color || existing.color;
				existing.endpoint = entry.endpoint || existing.endpoint;
				existing.context_used_pct = entry.context_used_pct ?? existing.context_used_pct;
				existing.queue_depth = entry.queue_depth ?? existing.queue_depth;
				existing.busy = entry.busy ?? existing.busy;
				existing.model = entry.model ?? existing.model;
				// #1083: `null` is a real answer (sources missing) and must overwrite a
				// previous count — a stale number is worse than `unknown`.
				existing.workload = entry.workload ?? null;
				// #1547: treat each refreshed registry entry's `container` as authoritative so
				// a peer reloading as a native host process under the same session ID clears
				// any stale sandbox icon.
				existing.container = typeof entry.container === "string" && entry.container.trim() ? entry.container.trim() : null;
				existing.remote = entry.remote === true;
				existing.machine = typeof entry.machine === "string" && entry.machine.trim() ? entry.machine.trim() : null;
				existing.staleCount = 0;
				log.debug(opts.refreshOnUpdate ? "fs_watch_heartbeat_rename" : "fs_watch_heartbeat", entry.name, "ctx", entry.context_used_pct, "busy", existing.busy);
				evaluatePeerIdleWake(entry.coms_session_id);
				if (opts.refreshOnUpdate) maybeRefreshWidget();
				else emitComsPeers();
				return;
			}
			const card: AgentCard & { staleCount: number } = {
				name: entry.name, endpoint: entry.endpoint, purpose: entry.purpose, model: entry.model,
				color: entry.color, context_used_pct: entry.context_used_pct ?? 0,
				queue_depth: entry.queue_depth ?? 0, busy: entry.busy ?? false, tasks_summary: null, staleCount: 0,
				workload: entry.workload ?? null,
				container: typeof entry.container === "string" && entry.container.trim() ? entry.container.trim() : null,
				remote: entry.remote === true,
				machine: typeof entry.machine === "string" && entry.machine.trim() ? entry.machine.trim() : null,
			};
			// Invalidate any stale explicit-kill marker when a replacement peer registers (#1682).
			explicitlyKilledSessions.delete(entry.coms_session_id);
			explicitlyKilledNames.delete(entry.name);
			peerCards.set(entry.coms_session_id, card);
			log.info(opts.refreshOnUpdate ? "fs_watch_peer_added" : "fs_watch_peer_added_via_change", entry.name, entry.coms_session_id);
			if (!peerTaskSnapshots.has(entry.coms_session_id)) {
				void refreshPeerTasksFromHub(entry.coms_session_id).then((tasks) => {
					if (tasks !== null && !shuttingDown && sessionGeneration === startGen) {
						evaluatePeerIdleWake(entry.coms_session_id, { skipFetch: true });
					}
				});
			}
			evaluatePeerIdleWake(entry.coms_session_id);
			maybeRefreshWidget();
			const wasKnown = knownPeerSessions.has(entry.coms_session_id);
			if (!welcomeShown) {
				log.debug("welcome_retroactive", entry.name);
				showWelcomeIfNeeded();
			}
			const peerProject = identity?.project ?? project;
			const shouldWakeForSpawn = !wasKnown && !shuttingDown && consumePendingSpawnedPeer(peerProject, entry.name, entry.instance_id);
			if ((welcomeShown && !knownPeerSessions.has(entry.coms_session_id)) || shouldWakeForSpawn) {
				knownPeerSessions.set(entry.coms_session_id, entry.name);
				emitPeerJoinedNotification(entry, peerProject, shouldWakeForSpawn);
			}
		};

		const handleWsHubPeerEvent = (eventName: string, payload: any) => {
			if (!identity || shuttingDown) return;
			if (eventName === "coms.peer.joined" || eventName === "coms.peer.updated") {
				const mapped = mapHubPeerToRegistryEntry(payload?.peer);
				if (!mapped || mapped.coms_session_id === identity.coms_session_id) return;
				if (mapped.project !== identity.project) {
					if (eventName === "coms.peer.joined" && consumePendingSpawnedPeer(mapped.project, mapped.name, mapped.instance_id)) {
						emitPeerJoinedNotification(mapped, mapped.project, true, true);
					}
					return;
				}
				upsertPeerFromEntry(mapped, { refreshOnUpdate: eventName === "coms.peer.joined", requireEndpoint: false });
				if (eventName === "coms.peer.joined") {
					void flushOutboxIfConnected();
				}
			} else if (eventName === "coms.peer.left") {
				const sid = typeof payload?.sessionId === "string" ? payload.sessionId : "";
				if (!sid || sid === identity.coms_session_id) return;
				const card = peerCards.get(sid);
				const leftName = typeof payload?.name === "string" && payload.name ? payload.name : card?.name ?? sid;
				if (peerCards.delete(sid) || knownPeerSessions.has(sid)) {
					announcePeerLeft(sid, leftName, { expectedLeave: payload?.reason === "reload" });
					maybeRefreshWidget();
				}
			}
		};
		const handleWsHubTaskEvent = (eventName: string, payload: any, eventSessionId?: string) => {
			if (eventName !== "task.changed" || !identity || shuttingDown) return;
			if (payload?.action === "disconnected") return;
			const hubSid =
				typeof eventSessionId === "string" && eventSessionId.trim()
					? eventSessionId.trim()
					: typeof payload?.sessionId === "string" && payload.sessionId.trim()
						? payload.sessionId.trim()
						: "";
			const sid = resolvePeerComsSessionId(hubSid);
			if (!sid || sid === identity.coms_session_id) return;
			if (!Array.isArray(payload?.tasks)) return;
			peerTaskEventSeq.set(sid, (peerTaskEventSeq.get(sid) ?? 0) + 1);
			peerTaskSnapshots.set(sid, payload.tasks);
			delegatedPendingTasks.delete(sid);
			log.debug("peer_task_snapshot_updated_from_event", {
				sid,
				hubSid,
				action: typeof payload?.action === "string" ? payload.action : undefined,
				count: payload.tasks.length,
			});
			evaluatePeerIdleWake(sid, { forceTaskCheck: true, skipFetch: true });
		};
		onWsHubPeerEventReady = handleWsHubPeerEvent;
		for (const queuedEv of pendingWsHubEvents.splice(0)) {
			handleWsHubPeerEvent(queuedEv.event, queuedEv.payload);
		}
		onWsHubTaskEventReady = handleWsHubTaskEvent;
		for (const queuedTaskEv of pendingWsHubTaskEvents.splice(0)) {
			handleWsHubTaskEvent(queuedTaskEv.event, queuedTaskEv.payload, queuedTaskEv.sessionId);
		}
		onWsHubReboundRefresh = (targetClient: WsHubClient, rebindGen: number) => {
			void listWsHubPeers(identity?.project ?? project).then((peers) => {
				if (
					shuttingDown ||
					sessionGeneration !== startGen ||
					!identity ||
					wsHubClient !== targetClient ||
					wsHubRebindGeneration !== rebindGen
				) {
					return;
				}
				for (const entry of peers) {
					if (entry.coms_session_id === identity.coms_session_id) continue;
					if (entry.explicit) continue;
					upsertPeerFromEntry(entry, { refreshOnUpdate: false, requireEndpoint: false });
				}
				maybeRefreshWidget();
			});
		};

		// Start task heartbeat keepalive timer (#731)
		if (taskHeartbeatTimer) { try { clearInterval(taskHeartbeatTimer); } catch { /* ignore */ } }
		taskHeartbeatTimer = setInterval(async () => {
			if (!identity || shuttingDown) return;
			try {
				const tasks = await getComsOriginTasks();
				for (const task of tasks) {
					if (!task.createdBy.endpoint) continue;
					try {
						await sendEnvelope(task.createdBy.endpoint, {
							type: "task_update",
							msg_id: ulid(),
							sender_session: identity.coms_session_id,
							sender_endpoint: identity.endpoint,
							hops: 0,
							timestamp: nowIso(),
							task_id: task.taskId,
							subject: task.subject,
							status: task.status,
							sender_name: identity.name,
						});
					} catch {}
				}
			} catch {}
		}, TASK_HEARTBEAT_MS);
		try { (taskHeartbeatTimer as any).unref?.(); } catch {}

		// #924 §6: while processing an inbound, periodically tell the sender
		// we are still working. The signal ANNOTATES their pending reply —
		// it never fulfills it. sendEnvelope only (no ctx access), so no
		// live-ctx guard is required; cleared on shutdown.
		if (progressSignalTimer) { try { clearInterval(progressSignalTimer); } catch { /* ignore */ } }
		progressSignalTimer = setInterval(() => {
			if (!identity || shuttingDown || !processingInbound || !currentInbound || currentInbound.fulfilled) return;
			const nowMs = Date.now();
			if (currentInbound.lastProgressAt && nowMs - currentInbound.lastProgressAt < PROGRESS_SIGNAL_INTERVAL_MS) return;
			currentInbound.lastProgressAt = nowMs;
			const elapsedSec = Math.max(0, Math.round((nowMs - new Date(currentInbound.queued_at).getTime()) / 1000));
			log.debug("progress_signal_sent", currentInbound.msg_id, "to", currentInbound.sender_name, "elapsed", elapsedSec);
			void sendEnvelope(currentInbound.sender_endpoint, {
				type: "progress",
				msg_id: currentInbound.msg_id,
				sender_session: identity.coms_session_id,
				sender_endpoint: identity.endpoint,
				hops: 0,
				timestamp: nowIso(),
				note: `still processing (${elapsedSec}s since queued)`,
				sender_name: identity.name,
			}).catch(() => { /* best-effort */ });
		}, PROGRESS_SIGNAL_INTERVAL_MS);
		try { (progressSignalTimer as any).unref?.(); } catch {}

		// Keepalive — heartbeat to pi-ws-server
		keepaliveTimer = setInterval(() => {
			if (!identity || shuttingDown) return;
			try {
				if ((agentRunning || beforeAgentStartPending) && currentCtx && isLiveExtensionCtx(currentCtx) && typeof currentCtx.isIdle === "function") {
					try {
						if (currentCtx.isIdle() === true) {
							log.debug("agent_busy_self_healed", { agentRunning, beforeAgentStartPending });
							agentRunning = false;
							beforeAgentStartPending = false;
						}
					} catch {}
				}
				writeLiveRegistry();
			} catch {}
		}, KEEPALIVE_INTERVAL_MS);
		try { (keepaliveTimer as any).unref?.(); } catch {}

		} // end mode guard for timers

		// #1430: restore any inbound messages persisted across a `/reload` boundary for this session.
		const restoredInbounds = await restoreReloadQueue(
			registry,
			project,
			comsSessionId,
			startOptions?.reload === true,
		);
		if (restoredInbounds.length > 0 && !shuttingDown && sessionGeneration === startGen && identity) {
			for (const ib of restoredInbounds) {
				inboundQueue.set(ib.msg_id, ib);
				rememberSeenInboundMsgId(ib.msg_id, false);
			}
			// Mark busy immediately so newly arriving prompts queue behind restored items
			// until the next-tick drain injects the head of the queue (after session_start
			// finishes enabling coms_* tools and rebuilding extension resources).
			setProcessingInbound(true);
			maybeRefreshWidget();
			const drainCtx = ctx;
			reloadDrainTimer = setTimeout(() => {
				reloadDrainTimer = null;
				if (shuttingDown || !identity || sessionGeneration !== startGen) return;
				void drainNextInbound({ bundle: true, onFail: "fail_orphans", streaming: false, ctx: drainCtx }, startGen);
			}, 0);
			reloadDrainTimer.unref?.();
		}

		return getSelf();
	}

	if (!deferred) {
		pi.on("session_start", async (event: any, ctx) => {
			await startPeer(ctx, event?.reason === "reload" ? { reload: true } : undefined);
		});
	}

	// ━━ Helpers used by tools ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

	// ━━ Pool widget rendering ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
	function renderPool(width: number, theme: Theme): string[] {
		interface Row {
			name: string;
			model: string;
			color: string;
			purpose: string;
			pct: number | null;
			pending: boolean;
			stale: boolean;
			tasks?: { total: number; completed: number; in_progress: number } | null;
			/** #1083: own-report of active work; null renders `unknown`, never 0. */
			workload: PeerWorkloadCounts | null;
			queue_depth: number;
			busy: boolean;
			container?: string | null;
			remote?: boolean;
			machine?: string | null;
			progress?: string;
		}
		const rows: Row[] = [];

		// Latest progress note per target peer from our pending replies (#924 §6).
		// Entries keep living ~60s after their reply (coms_get grace period) —
		// a result already set means the reply landed, so the ⏳ note must not
		// linger for that whole window.
		const progressByPeer = new Map<string, { note: string; at: string }>();
		for (const pr of pendingReplies.values()) {
			if (!pr.progress || !pr.target_name || pr.result) continue;
			const existing = progressByPeer.get(pr.target_name);
			// Compare timestamp-vs-timestamp (Qodo e4a2a85b): the stored value
			// is {note, at}, never the note text.
			if (!existing || pr.progress.at > existing.at) progressByPeer.set(pr.target_name, { note: pr.progress.note, at: pr.progress.at });
		}

		for (const [sid, card] of peerCards.entries()) {
			if (identity && sid === identity.coms_session_id) continue;
			rows.push({
				name: card.name,
				model: card.model,
				color: card.color,
				purpose: card.purpose,
				pct: card.context_used_pct,
				pending: false,
				stale: (card.staleCount ?? 0) >= 3,
				tasks: card.tasks_summary,
				workload: card.workload ?? null,
				queue_depth: card.queue_depth ?? 0,
				busy: card.busy ?? false,
				container: card.container ?? null,
				remote: card.remote === true,
				machine: card.machine ?? null,
				progress: progressByPeer.get(card.name)?.note,
			});
		}

		const widgetCwd = identity?.cwd || currentCtx?.cwd || process.cwd();
		const widgetMode = getWidgetMode("coms", widgetCwd);
		// Advertise only the binding accepted at registration (never an unbound settings edit).
		const shortcutHint = getRegisteredWidgetShortcut("widget_coms_shortcut");
		const remoteCount = rows.filter((r) => r.remote === true).length;
		const localCount = rows.length - remoteCount;
		if (widgetMode === "collapsed") {
			const busyCount = rows.filter((r) => !r.stale && isPeerBusy(r)).length;
			return [
				formatComsCollapsedHeader({
					width: Math.max(0, width),
					identity,
					pendingCount: getPendingInboundCount(),
					shortcutHint,
					peerCount: rows.length,
					localCount,
					remoteCount,
					busyCount,
					theme,
					colorizeName: hexFg,
				}),
			];
		}

		// Border helpers — sandwich the body with single-line box-drawing rules
		// so the widget reads as its own block above the minimal footer. The
		// top border carries a branded ` coms ` tag so the widget reads as its
		// own block; bottom border stays a plain rule for minimalism.
		const safeWidth = Math.max(0, width);
		const topBorder = formatComsTopBorder({
			width: safeWidth,
			identity,
			pendingCount: getPendingInboundCount(),
			shortcutHint,
			peerCount: rows.length,
			localCount,
			remoteCount,
			theme,
			colorizeName: hexFg,
		});
		const bottomBorder = safeWidth < 12
			? theme.fg("dim", "━".repeat(safeWidth))
			: theme.fg("dim", "┗" + "━".repeat(safeWidth - 2) + "┛");

		if (rows.length === 0) {
			const emptyMsg = theme.fg("muted", "no peers connected");
			return [
				topBorder,
				truncateToWidth(theme.fg("dim", " ") + emptyMsg, width),
				bottomBorder,
			];
		}

		rows.sort((a, b) => a.name.localeCompare(b.name));

		const out: string[] = [topBorder];

		for (const r of rows) {
			const pctNum = r.pct ?? 0;
			const filled = Math.max(0, Math.min(15, Math.round((pctNum / 100) * 15)));
			const empty = 15 - filled;
			const pctLabel = r.pct == null ? "--%" : `${r.pct}%`;
			const runtimeIcon = peerRuntimeIcon(r);
			const remoteBadge = formatRemotePeerBadge(r);

			if (r.stale) {
				const staleRemote = remoteBadge ? ` ${remoteBadge}` : "";
				const dimRow = `✗ ${runtimeIcon} ${sanitizePeerText(r.name, 40).padEnd(12)}${staleRemote} ${abbreviateModel(r.model).padEnd(14)} [${"-".repeat(15)}] ${pctLabel.padStart(4)}  —  ${sanitizePeerText(r.purpose, 120)}`;
				out.push(truncateToWidth(" " + theme.fg("dim", dimRow), width));
				continue;
			}

			const swatch = r.pending ? theme.fg("dim", "●") : hexFg(r.color, "●");
			const namePart = theme.fg("accent", sanitizePeerText(r.name, 40).padEnd(12));
			const remotePart = remoteBadge ? " " + theme.fg("accent", remoteBadge) : "";
			const modelPart = theme.fg("dim", abbreviateModel(r.model).padEnd(14));
			const barFill = r.pending
				? theme.fg("dim", "-".repeat(15))
				: hexFg(r.color, "#".repeat(filled)) + theme.fg("dim", "-".repeat(empty));
			const bar = theme.fg("warning", "[") + barFill + theme.fg("warning", "]");
			const pctPart = " " + theme.fg("accent", pctLabel.padStart(4));
			const sep = theme.fg("dim", "  —  ");
			// #1084: peer text is another process's input — never let it drive the terminal.
			const purposePart = theme.fg("muted", sanitizePeerText(r.purpose, 120));

			// #1083: active work the peer counted itself. The legacy `tasks_summary` part is
			// replaced by this suffix: `✓N` is the same number, active-only, so showing both
			// was one fact twice — and `unknown` must never sit next to a fabricated count.
			const workloadPart = renderWorkloadPart(r.workload, theme);
			const queuePart = renderQueuePart(r.queue_depth, theme);
			const busyPart = isPeerBusy(r) ? " " + theme.fg("warning", "busy") : "";
			const progressPart = r.progress ? " " + theme.fg("dim", `⏳${r.progress}`) : "";
			const line = " " + swatch + " " + runtimeIcon + " " + namePart + remotePart + " " + modelPart + " " + bar + pctPart + workloadPart + queuePart + busyPart + progressPart + sep + purposePart;
			out.push(truncateToWidth(line, width));
		}

		out.push(bottomBorder);
		return out;
	}

	let unsubPoolVisibility: Array<() => void> = [];

	function clearPoolVisibilityListeners(): void {
		for (const unsub of unsubPoolVisibility) {
			try { unsub(); } catch { /* ignore */ }
		}
		unsubPoolVisibility = [];
	}

	function registerPoolVisibilityListeners(): void {
		clearPoolVisibilityListeners();
		const refresh = (): void => {
			if (!currentCtx || !isLiveExtensionCtx(currentCtx)) return;
			lastPoolSnapshot = "";
			installPoolWidget(currentCtx);
		};
		try {
			unsubPoolVisibility.push(pi.events.on(TOGGLE_ALL_WIDGETS_EVENT, () => refresh()));
			unsubPoolVisibility.push(pi.events.on(WIDGET_MODE_CHANGED_EVENT, (data: unknown) => {
				const evt = data as Partial<WidgetModeChangedEvent> | undefined;
				if (evt?.widget && evt.widget !== "coms") return;
				refresh();
			}));
		} catch (e: any) {
			log.warn("coms_pool_visibility_subscribe_failed", { error: e?.message });
		}
	}

	function installPoolWidget(ctx: ExtensionContext): void {
		if (!isLiveExtensionCtx(ctx) || !ctx.hasUI) return;
		try {
			ctx.ui.setWidget("coms-pool", (_tui, theme) => ({
				invalidate() {},
				render(width: number): string[] {
					return renderPool(width, theme);
				},
			}), { placement: "belowEditor" });
		} catch {
			// non-fatal
		}
	}

	// ━━ Ping cycle ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
	async function resolveTargetWithProject(target: string): Promise<{ entry: RegistryEntry; project: string } | null> {
		syncSharedWsHubClient();
		if (!wsHubActive || !wsHubClient?.isConnected()) {
			log.debug("resolveTarget", target, "→ not_found (ws-hub disconnected)");
			return null;
		}
		const allHubPeers = await listWsHubPeers();
		const ownProject = identity?.project;
		const sameProj = ownProject ? allHubPeers.filter((p) => p.project === ownProject) : [];
		const byLocalSid = sameProj.find((p) => p.coms_session_id === target);
		if (byLocalSid) return { entry: byLocalSid, project: byLocalSid.project };
		const byLocalName = sameProj.filter((p) => p.name === target);
		if (byLocalName.length > 0) {
			byLocalName.sort((a, b) => {
				const ha = a.heartbeat_at ? Date.parse(a.heartbeat_at) || 0 : 0;
				const hb = b.heartbeat_at ? Date.parse(b.heartbeat_at) || 0 : 0;
				if (hb !== ha) return hb - ha;
				return a.coms_session_id.localeCompare(b.coms_session_id);
			});
			return { entry: byLocalName[0], project: byLocalName[0].project };
		}
		const byAnySid = allHubPeers.find((p) => p.coms_session_id === target);
		if (byAnySid) return { entry: byAnySid, project: byAnySid.project };
		const byAnyName = allHubPeers.find((p) => p.name === target);
		if (byAnyName) return { entry: byAnyName, project: byAnyName.project };
		log.debug("resolveTarget", target, "→ not_found");
		return null;
	}

	async function resolveTarget(target: string): Promise<RegistryEntry | null> {
		const hit = await resolveTargetWithProject(target);
		return hit?.entry ?? null;
	}

	const WS_HUB_NOT_RUNNING_ERROR = "pi-ws-server is not running — run /pi-ws start";

	function assertWsHubConnected(): void {
		syncSharedWsHubClient();
		if (!wsHubActive || !wsHubClient?.isConnected()) {
			throw new Error(WS_HUB_NOT_RUNNING_ERROR);
		}
	}

	async function resolveLiveTarget(ref: string): Promise<RegistryEntry> {
		assertWsHubConnected();
		const target = await resolveTarget(ref);
		if (!target) {
			assertWsHubConnected();
			throw new Error(`coms: no live agent matching "${ref}"`);
		}
		return target;
	}

	async function resolveLiveTargetWithProject(ref: string): Promise<{ entry: RegistryEntry; project: string }> {
		assertWsHubConnected();
		const hit = await resolveTargetWithProject(ref);
		if (!hit) {
			assertWsHubConnected();
			throw new Error(`coms: no live agent matching "${ref}"`);
		}
		return hit;
	}

	/** Resolve this session's connected `pi-ws-server` client via `session-bridge.ts`. */
	function resolveSessionWsHubClient(): WsHubClient | null {
		const sessionKey =
			identity?.pi_session_id?.trim() ||
			(currentCtx ? resolveBridgeSessionKey(currentCtx) : DEFAULT_BRIDGE_SESSION_KEY);
		const exact = publishedWsHubClient(sessionKey);
		if (exact) return exact;
		return sessionKey !== DEFAULT_BRIDGE_SESSION_KEY ? publishedWsHubClient() : null;
	}

	/**
	 * Primary peer-task transport (#1890): invoke `task.{create,list,get,update,delete}`
	 * on `pi-ws-server`, which forwards to the owning peer's live `TaskStore`.
	 * Returns `{ ok: false }` only when the hub or target peer is unreachable on WS
	 * (never swallowing domain errors like `not_found`, `ownership_denied`, or `tasks_disabled`).
	 */
	async function tryPeerTaskRpc<T>(
		target: RegistryEntry,
		method: "create" | "list" | "get" | "update" | "delete",
		params?: Record<string, unknown>,
		opts?: { timeoutMs?: number },
	): Promise<{ ok: true; result: T } | { ok: false; reason: string }> {
		const wsClient = resolveSessionWsHubClient();
		const targetSessionId = typeof target.pi_session_id === "string" ? target.pi_session_id.trim() : "";
		if (!wsClient?.isConnected()) {
			return { ok: false, reason: "ws_hub_not_connected" };
		}
		if (!targetSessionId) {
			return { ok: false, reason: "missing_pi_session_id" };
		}
		try {
			const result = await wsClient.rpc<T>("task", method, params, {
				targetSessionId,
				...(opts?.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
			});
			return { ok: true, result };
		} catch (err) {
			if (isWsHubUnavailableError(err)) {
				const code = (err as any)?.code ?? "ws_hub_unavailable";
				log.warn("coms_task_ws_hub_fallback", {
					op: method,
					target: target.name,
					targetSessionId,
					code,
					error: err instanceof Error ? err.message : String(err),
				});
				return { ok: false, reason: code };
			}
			throw err;
		}
	}

	function formatPeerTaskRpcError(target: RegistryEntry, reason: string): string {
		if (
			reason === "ws_hub_not_connected" ||
			reason === "not_connected" ||
			reason === "connection_closed" ||
			reason === "ws_hub_unavailable"
		) {
			return "pi-ws-server is not running — run /pi-ws start";
		}
		if (reason === "missing_pi_session_id") {
			return `peer "${target.name}" has no pi_session_id registered on pi-ws-server`;
		}
		return `pi-ws-server task RPC failed for "${target.name}" (${reason}) — ensure pi-ws-server is running (/pi-ws status)`;
	}

	/** #1890: shared peer task read path — strictly over `pi-ws-server` `task.*` RPC (zero local-disk fallback). */
	async function listPeerTasksByTarget(
		targetOrRef: string | RegistryEntry,
	): Promise<{ target: RegistryEntry; tasks: any[]; transport: "ws-hub" }> {
		const target = typeof targetOrRef === "string" ? await resolveLiveTarget(targetOrRef) : targetOrRef;
		const rpcRes = await tryPeerTaskRpc<{ tasks?: any[] }>(target, "list", {});
		if (!rpcRes.ok) {
			throw new Error(formatPeerTaskRpcError(target, rpcRes.reason));
		}
		const tasks = Array.isArray(rpcRes.result?.tasks) ? rpcRes.result.tasks : [];
		log.debug("peer_tasks_listed", { peer: target.name, source: "ws_hub_rpc", count: tasks.length });
		return { target, tasks, transport: "ws-hub" };
	}

	/** Shared prompt delivery (#924 §2): builds the envelope (with the sender's
	 *  task reminder appended), registers the pending reply, sends, auto-creates
	 *  tasks, and appends to history. Used by coms_send and coms_broadcast. */
	async function deliverPrompt(
		target: RegistryEntry,
		params: {
			prompt: string;
			conversation_id?: string;
			response_schema?: object;
			tasks?: Array<{ subject: string; description: string }>;
			steer?: boolean;
			priority?: boolean;
			/** #1077: set ONLY by the command layer (`/coms tell`, peers overlay). The coms_* tools
			 *  never pass it, so tool input cannot claim human authority. */
			userAuthored?: boolean;
			/** Target peer's project when explicitly known (e.g. cross-project user send). */
			targetProject?: string;
		},
	): Promise<{ msg_id: string; hops: number }> {
		if (!identity) throw new Error("coms not initialised");
		const origin = resolvePromptOrigin(params.userAuthored);
		// A human typing `/coms tell` starts a conversation: it does not inherit the hop depth of the
		// peer message this session happens to be answering, so the cap cannot refuse the user.
		const hops = params.userAuthored === true ? 0 : currentInbound ? currentInbound.hops + 1 : 0;
		if (hops >= maxHops) {
			throw new Error(`coms: hop limit reached (${hops} >= ${maxHops})`);
		}
		const msg_id = ulid();
		// Append sender's active tasks for this peer to the prompt via `pi-ws-server` RPC only.
		let promptText = params.prompt;
		try {
			const rpcList = await tryPeerTaskRpc<{ tasks?: any[] }>(target, "list", {}, { timeoutMs: 500 });
			const allTasks = rpcList.ok && Array.isArray(rpcList.result?.tasks) ? rpcList.result.tasks : null;
			if (allTasks) {
				const myTasks = allTasks.filter((t: any) =>
					(t.status === "pending" || t.status === "in_progress") &&
					t.createdBy?.session === identity!.coms_session_id
				);
				if (myTasks.length > 0) {
					const taskLines = myTasks.map((t: any) => `#${t.id} [${t.status}] ${t.subject}`).join("\n");
					promptText += `\n\n---\nReminder - Tasks assigned to you by ${identity!.name}:\n${taskLines}`;
					log.debug("outbound_task_reminder_attached", { msg_id, target: target.name, count: myTasks.length });
				}
			}
		} catch (error) {
			log.debug("outbound_task_reminder_skipped", {
				msg_id,
				target: target.name,
				error: error instanceof Error ? error.message : String(error),
			});
		}
		const env: PromptEnvelope = {
			type: "prompt",
			msg_id,
			sender_session: identity.coms_session_id,
			sender_endpoint: identity.endpoint,
			sender_name: identity.name,
			sender_cwd: identity.cwd,
			hops,
			timestamp: nowIso(),
			prompt: promptText,
			conversation_id: params.conversation_id ?? null,
			response_schema: (params.response_schema as object | undefined) ?? null,
			tasks: params.tasks ?? null,
			...(params.steer ? { steer: true } : {}),
			...(params.priority ? { priority: true } : {}),
			origin,
		};

		// Register before sending. A peer may acknowledge and respond before
		// task creation's dynamic import completes.
		let resolveFn!: (v: { response?: any; error?: string | null }) => void;
		let rejectFn!: (e: Error) => void;
		const promise = new Promise<{ response?: any; error?: string | null }>((res, rej) => {
			resolveFn = res;
			rejectFn = rej;
		});
		const verifiedTargetProject = params.targetProject ?? resolveVerifiedPeerProject(target.coms_session_id);
		const entry: PendingReply = {
			resolve: resolveFn,
			reject: rejectFn,
			timer: null,
			promise,
			target_name: target.name,
			target_project: verifiedTargetProject,
			created_at: nowIso(),
		};
		// Steers use the FULL timeout, same as normal sends (Qodo ccd126a8):
		// the receiver decides at arrival time whether to inject or queue, and
		// the sender cannot know which happened. An injected steer resolves in
		// milliseconds via the terminal "steered" receipt; a queued steer
		// (idle peer, cap reached, injection failure) is answered by the real
		// reply, which can legitimately take longer than any short timeout.
		// A short steer-specific timeout would orphan those late replies. The
		// only cost of the full timeout is a lingering entry when the receipt
		// is lost — one small object for at most timeoutMs.
		entry.timer = setTimeout(() => {
			if (entry.result) return;
			entry.result = { error: "timeout" };
			try { entry.resolve?.(entry.result); } catch { /* ignore */ }
			// Clean up timed-out entry from both maps
			const pSet = pendingOutbound.get(target.name);
			if (pSet) { pSet.delete(msg_id); if (pSet.size === 0) pendingOutbound.delete(target.name); }
			schedulePendingReplyCleanup(msg_id);
		}, timeoutMs);
		// Don't keep the event loop alive solely for this timer.
		try { (entry.timer as any).unref?.(); } catch { /* ignore */ }
		pendingReplies.set(msg_id, entry);

		const targetKey = target.name;
		if (!pendingOutbound.has(targetKey)) pendingOutbound.set(targetKey, new Set());
		pendingOutbound.get(targetKey)!.add(msg_id);

		try {
			await sendEnvelope(target.endpoint, env);
		} catch (error) {
			pendingReplies.delete(msg_id);
			pendingOutbound.get(targetKey)?.delete(msg_id);
			if (pendingOutbound.get(targetKey)?.size === 0) pendingOutbound.delete(targetKey);
			if (entry.timer) clearTimeout(entry.timer);
			throw error;
		}
		// A user-authored send is not the agent replying: guarding it would suppress the agent's own
		// reply to the same peer in this turn (the human's message and the answer are different
		// messages). Only tool/auto-capture sends claim "already replied".
		if (params.userAuthored !== true) comsSendCalledThisTurn.add(target.coms_session_id);

		if (params.tasks && params.tasks.length > 0 && target.coms_session_id) {
			const wsClient = resolveSessionWsHubClient();
			const hasWsRoute = Boolean(wsClient?.isConnected() && target.pi_session_id?.trim());
			if (!hasWsRoute) {
				log.error("tasks_auto_create_skipped", { msg_id, target: target.name, reason: "ws_hub_not_connected" });
			} else {
				try {
					const count = await createComsInboundTasks(
						params.tasks,
						{ sender_session: identity.coms_session_id, sender_name: identity.name, sender_endpoint: identity.endpoint },
						target.pi_session_id ?? "",
						wsClient,
					);
					if (count > 0) {
						if (!peerTaskSnapshots.has(target.coms_session_id)) {
							delegatedPendingTasks.set(
								target.coms_session_id,
								(delegatedPendingTasks.get(target.coms_session_id) ?? 0) + count,
							);
						}
						void refreshPeerTasksFromHub(target.coms_session_id).then((tasks) => {
							if (tasks !== null && !shuttingDown) evaluatePeerIdleWake(target.coms_session_id, { forceTaskCheck: true, skipFetch: true });
						});
						log.info("tasks_auto_created", msg_id, "to", target.name, "count", count);
					}
				} catch (error) {
					log.error("tasks_auto_create_failed", { msg_id, target: target.name, error: error instanceof Error ? error.message : String(error) });
				}
			}
		}

		appendComsHistory({
			direction: "out",
			msg_id,
			peer: target.name,
			...(entry.target_project ? { peer_project: entry.target_project } : {}),
			session: target.coms_session_id,
			preview: truncatePreview(promptText),
			status: [params.steer ? "steer" : null, params.priority ? "priority" : null].filter(Boolean).join("+") || "sent",
			origin,
		});
		log.debug("outbound_prompt", msg_id, "to", target.name, "hops", hops);
		return { msg_id, hops };
	}

	/** #1077: the user path refuses ambiguity — a human aiming at one peer must never land on
	 *  another, so unlike the agent tools (which pick the freshest match) this returns a message
	 *  that names the candidates and points at `--project`. */
	async function resolveUserTarget(name: string, project?: string): Promise<{ target?: RegistryEntry; project?: string; error?: string }> {
		if (!identity) return { error: "coms is not active — run /coms start first." };
		if (project) {
			// The value is joined under the coms root by pruneDeadEntries, so it is validated exactly
			// like the spawn path (no separators, no "..", no control chars) BEFORE anything is read.
			const problem = projectProblem(project);
			if (problem) {
				log.warn("user_send_project_refused", { project, reason: problem });
				return { error: `invalid --project: ${problem}` };
			}
		}
		syncSharedWsHubClient();
		if (!wsHubActive || !wsHubClient?.isConnected()) {
			return { error: "pi-ws-server is not connected — run /pi-ws start." };
		}
		const hubPeers = await listWsHubPeers(project);
		const matches = hubPeers
			.filter((entry) => entry.coms_session_id === name || entry.name === name)
			.map((entry) => ({ project: entry.project, entry }));
		const bySession = matches.filter((m) => m.entry.coms_session_id === name);
		const found = bySession.length > 0 ? bySession : matches;
		const problem = userTargetProblem(found.map((m) => ({ name: m.entry.name, project: m.project })), name, project);
		if (problem) {
			log.warn("user_send_refused", { target: name, matches: found.length, reason: problem });
			return { error: problem };
		}
		return { target: found[0].entry, project: found[0].project };
	}

	/** #1077 command-layer send: `/coms tell` and the peers overlay composer deliver through the
	 *  SAME path as coms_send, but they are the only callers that stamp origin "user" — exposed
	 *  directly on `ComsPeerRuntime` instead of a global side channel. Returns structured result
	 *  and never throws, so a delivery failure reaches the user instead of being dropped. */
	async function sendAsUser(params: ComsUserSendParams): Promise<ComsUserSendResult> {
		if (!identity) {
			return { ok: false, message: "coms is not active — run /coms start first." };
		}
		const resolved = await resolveUserTarget(params.target, params.project);
		if (!resolved.target) {
			// The decision and its one warn live in resolveUserTarget; this is the send path's trail.
			log.debug("user_send_target_missing", { target: params.target, project: params.project ?? null });
			tellLog.debug("tell_target_unresolved", { reason: resolved.error ?? "no match" });
			return { ok: false, message: resolved.error ?? `no live peer "${params.target}"` };
		}
		const target = resolved.target;
		if (params.expectedEndpoint !== undefined && target.endpoint !== params.expectedEndpoint) {
			log.warn("user_send_identity_changed", { target: params.target });
			return { ok: false, message: "peer session changed since selection; select the peer again" };
		}
		const safeTarget = sanitizePeerText(target.name, 40);
		try {
			const { msg_id } = await deliverPrompt(target, {
				prompt: params.prompt,
				userAuthored: true,
				targetProject: resolved.project ?? params.project,
			});
			log.info("user_send", msg_id, "to", target.name, "chars", params.prompt.length);
			tellLog.debug("tell_completion", { count: 1 });
			return { ok: true, message: `sent to ${safeTarget} (${msg_id})` };
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			log.error("user_send_failed", target.name, reason);
			return { ok: false, message: `delivery to ${safeTarget} failed: ${reason}` };
		}
	}

	// ━━ Tools ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

	function pruneDeadPeerCards(): void {
		// Peer presence is managed exclusively by pi-ws-server (coms.peer.left events).
	}

	registerPeerTool({
		name: "coms_send",
		label: "Coms Send",
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		description:
			"Send a prompt to a peer; returns msg_id on ack. Reply auto-delivers as a followUp (use coms_get to poll). Throws if unreachable or rejected.\n\n" +
			"- `tasks`: structured items added to the peer's task list.\n" +
			"- `steer=true`: inject into peer's IN-FLIGHT turn for course correction only (acked, never separately answered; cap 5/turn, excess queues). Do not steer idle peers or multi-part briefs.\n" +
			"- `priority=true`: jump peer's queued backlog for urgent messages.\n\n" +
			"⚠️ DO NOT call this to REPLY to a `[from <peer>]` inbound — your final assistant text auto-sends as the reply.",
		parameters: Type.Object({
			target: Type.String({ description: "Peer name (this project preferred; falls back across projects) or session_id (global)." }),
			prompt: Type.String({ description: "Prompt to send." }),
			conversation_id: Type.Optional(Type.String()),
			response_schema: Type.Optional(Type.Any({ description: "Optional JSON Schema for expected reply." })),
			tasks: Type.Optional(Type.Array(Type.Object({
				subject: Type.String({ description: "Task title" }),
				description: Type.String({ description: "Task details" }),
			}), { description: "Structured tasks to add to peer's list." })),
			steer: Type.Optional(Type.Boolean({ description: "Inject into in-flight turn (course correction only). Default false." })),
			priority: Type.Optional(Type.Boolean({ description: "Jump queued backlog (urgent). Default false." })),
		}),
		// #951: explicit result type so the blocked and delivered details shapes form
		// one union instead of racing TDetails inference.
		async execute(_callId, params): Promise<AgentToolResult<ComsSendDetails>> {
			if (!identity) {
				throw new Error("coms not initialised");
			}
			const { entry: target, project: targetProject } = await resolveLiveTargetWithProject(params.target);
			// Block coms_send to the sender when processing their delivered, non-interrupted inbound — auto-capture handles the reply (#1226)
			if (isAutoCaptureReplyBlocked(target.coms_session_id)) {
				log.info("coms_send_blocked", "to", target.name, "auto-capture will reply");
				return {
					content: [{ type: "text" as const, text: `coms_send blocked: you are responding to ${target.name}'s inbound message. Your assistant text will be auto-captured and sent back. Do NOT use coms_send to reply.` }],
					details: { blocked: true, reason: "processing_inbound", target: target.name },
				};
			}
			// Clear sender's prior pending messages on the receiver before delivering
			if ((params as any).clearPrevious) {
				throw new Error("coms_send clearPrevious is no longer allowed. Inspect with coms_queue_inspect, then explicitly clear with its preview_id.");
			}
			const { msg_id, hops } = await deliverPrompt(target, {
				prompt: params.prompt,
				conversation_id: params.conversation_id,
				response_schema: params.response_schema as object | undefined,
				tasks: params.tasks,
				steer: params.steer === true,
				priority: params.priority === true,
				targetProject,
			});
			const targetKey = target.name;

			// Peer status from peerCards
			const peerCard = peerCards.get(target.coms_session_id);
			const peer_queue_depth = peerCard?.queue_depth ?? 0;
			const peer_status = currentInbound && !currentInbound.fulfilled ? "processing" : "idle";

			// Warn if pending messages exist
			const pendingCount = (pendingOutbound.get(targetKey)?.size ?? 1) - 1; // exclude this one
			const pendingWarn = pendingCount > 0
				? `\n⚠️ You have ${pendingCount} pending message(s) to ${targetKey} that haven't been answered yet. Wait for responses or use coms_queue_inspect + coms_queue_clear to replace them.`
				: "";

			return {
				content: [{ type: "text" as const, text: `coms_send → ${target.name}\nmsg_id ${msg_id}\nhops ${hops}${pendingWarn}` }],
				details: { msg_id, target: target.name, target_session: target.coms_session_id, hops, peer_queue_depth, peer_status },
			};
		},
		renderCall(args, theme) {
			const tgt = (args as any).target ?? "?";
			const prompt = (args as any).prompt ?? "";
			const preview = prompt.length > 60 ? prompt.slice(0, 57) + "..." : prompt;
			return new Text(
				theme.fg("toolTitle", theme.bold("coms_send ")) +
				theme.fg("accent", tgt) +
				theme.fg("dim", " — ") +
				theme.fg("muted", preview),
				0, 0,
			);
		},
		renderResult(result, options, theme) {
			const d = result.details as any;
			const rawText = extractMessageText(result.content);
			if (!d) {
				return new Text(rawText, 0, 0);
			}
			const compact = new Text(
				theme.fg("success", "→ ") +
				theme.fg("accent", d.target) +
				theme.fg("dim", `  msg_id `) +
				theme.fg("warning", d.msg_id),
				0, 0,
			);
			if (options.expanded) {
				return rawText ? new Text(rawText, 0, 0) : compact;
			}
			return wrapHoverPreview(compact, {
				expanded: false,
				pinOnClick: false,
				maxLines: 14,
				theme,
				getPreview: () => buildPreviewTooltipContent(`coms_send → ${d.target ?? "peer"}`, rawText, { maxLines: 14, footerHint: "click or ctrl+o to expand" }),
			});
		},
	});

	registerPeerTool({
		name: "coms_broadcast",
		label: "Coms Broadcast",
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		description:
			"Broadcast one prompt to multiple peers at once; returns per-peer msg_id or error (partial failures reported). " +
			"Replies auto-deliver as followUps. Use targets=[\"*\"] for all non-explicit peers in this project.",
		parameters: Type.Object({
			targets: Type.Array(Type.String(), { minItems: 1, description: "Peer names, session_ids, or [\"*\"] for all project peers (excl. explicit)." }),
			prompt: Type.String({ description: "Prompt to send." }),
			response_schema: Type.Optional(Type.Any({ description: "Optional JSON Schema for each reply." })),
			tasks: Type.Optional(Type.Array(Type.Object({
				subject: Type.String({ description: "Task title" }),
				description: Type.String({ description: "Task details" }),
			}), { description: "Structured tasks to add to each peer's list." })),
			priority: Type.Optional(Type.Boolean({ description: "Jump each peer's queued backlog. Default false." })),
		}),
		async execute(_callId, params) {
			if (!identity) {
				throw new Error("coms not initialised");
			}
			assertWsHubConnected();
			// Resolve target list. "*" expands to every registry peer in the
			// project — those entries are reused directly (no per-id
			// re-resolve, which would re-probe every socket N times).
			const resolved = new Map<string, { entry: RegistryEntry; project: string }>();
			if (params.targets.includes("*")) {
				const localEntries = await listWsHubPeers(identity.project);
				for (const e of localEntries) {
					if (e.coms_session_id === identity.coms_session_id) continue;
					if (e.explicit) continue;
					resolved.set(e.coms_session_id, { entry: e, project: identity.project });
				}
			}
			// Named targets resolve individually; an unresolvable name is
			// reported as a per-target error (never silently dropped).
			const sendResults: BroadcastTargetResult[] = [];
			for (const t of params.targets) {
				if (t === "*") continue;
				const hit = await resolveTargetWithProject(t);
				if (!hit) {
					log.warn("broadcast_target_unresolved", t);
					sendResults.push({ target: t, status: "error", error: `no live agent matching "${t}"` });
					continue;
				}
				resolved.set(hit.entry.coms_session_id, hit);
			}
			if (resolved.size === 0) {
				assertWsHubConnected();
				const detail = sendResults.map((r) => r.error).join("; ");
				throw new Error(`coms_broadcast: no live agent matching [${params.targets.join(", ")}]${detail ? ` — ${detail}` : ""}`);
			}
			// Same-sender inbound block applies per target: auto-capture replies.
			await Promise.allSettled([...resolved.values()].map(async ({ entry: target, project: targetProject }) => {
				if (isAutoCaptureReplyBlocked(target.coms_session_id)) {
					sendResults.push({ target: target.name, status: "error", error: "blocked: auto-capture will reply to this peer" });
					return;
				}
				try {
					const { msg_id, hops } = await deliverPrompt(target, {
						prompt: params.prompt,
						response_schema: params.response_schema as object | undefined,
						tasks: params.tasks,
						priority: params.priority === true,
						targetProject,
					});
					sendResults.push({ target: target.name, msg_id, hops, status: "sent" });
				} catch (error) {
					sendResults.push({ target: target.name, status: "error", error: error instanceof Error ? error.message : String(error) });
				}
			}));
			const summary = summarizeBroadcast(sendResults);
			log.info("broadcast_sent", "targets", resolved.size, "sent", summary.sent, "failed", summary.failed);
			return {
				content: [{ type: "text" as const, text: summary.text }],
				details: { results: sendResults, sent: summary.sent, failed: summary.failed, targets: [...resolved.keys()] },
			};
		},
		renderCall(args, theme) {
			const tgts = (args as any).targets;
			const list = Array.isArray(tgts) ? tgts.join(",") : String(tgts ?? "?");
			return new Text(
				theme.fg("toolTitle", theme.bold("coms_broadcast")) + theme.fg("dim", ` ${list}`),
				0, 0,
			);
		},
		renderResult(result, options, theme) {
			const d = result.details as any;
			const rows = d && Array.isArray(d.results)
				? (d.results as BroadcastTargetResult[]).map((r) =>
					r.status === "sent"
						? `${theme.fg("success", "✓")} ${theme.fg("accent", r.target)} ${theme.fg("dim", r.msg_id ?? "")}`
						: `${theme.fg("error", "✗")} ${theme.fg("accent", r.target)} ${theme.fg("dim", r.error ?? "error")}`,
				).join("\n")
				: "";
			const summaryLine = theme.fg("accent", `📡 ${d?.sent ?? 0}/${(d?.results ?? []).length} sent`);
			if (options.expanded) {
				return new Text(rows ? summaryLine + "\n" + rows : summaryLine, 0, 0);
			}
			const compact = new Text(summaryLine, 0, 0);
			if (!rows) return compact;
			return wrapHoverPreview(compact, {
				expanded: false,
				pinOnClick: false,
				maxLines: 14,
				theme,
				getPreview: () => buildPreviewTooltipContent(`coms_broadcast (${d?.sent ?? 0}/${(d?.results ?? []).length})`, rows, { maxLines: 14, footerHint: "click or ctrl+o to expand" }),
			});
		},
	});

	registerPeerTool({
		name: "coms_history",
		label: "Coms History",
		annotations: READ_ONLY_LOCAL_ANNOTATIONS,
		description:
			"Query local coms message history (prompts, steers, replies, status), newest last. Previews are truncated.",
		parameters: Type.Object({
			peer: Type.Optional(Type.String({ description: "Filter by peer name." })),
			direction: Type.Optional(Type.Union([Type.Literal("out"), Type.Literal("in"), Type.Literal("steer"), Type.Literal("response_out"), Type.Literal("response_in")], { description: "out|in|steer|response_out|response_in (sent|received|mid-turn steer|replies sent|replies received)." })),
			msg_id: Type.Optional(Type.String({ description: "Filter by msg_id." })),
			since: Type.Optional(Type.String({ description: "Inclusive ISO timestamp lower bound." })),
			status: Type.Optional(Type.String({ description: "Case-insensitive substring match on status (e.g. queued, replied, error)." })),
			all_sessions: Type.Optional(Type.Boolean({ description: "Include all sessions on this machine. Default false." })),
			limit: Type.Optional(Type.Number({ description: "Max records (default 50, max 500)." })),
		}),
		async execute(_callId, params) {
			const records = queryHistoryRecords(registry.historyPath(), {
				peer: params.peer,
				direction: params.direction,
				msg_id: params.msg_id,
				since: params.since,
				status: params.status,
				owner: params.all_sessions === true ? undefined : identity?.coms_session_id,
				limit: params.limit,
			});
			const lines = records.map((r) =>
				`${r.ts} [${r.direction}] ${r.peer}${r.origin === "user" ? " (USER)" : ""} — ${r.preview}${r.status ? ` (${r.status})` : ""} [${r.msg_id}]`);
			const text = records.length === 0
				? "No matching coms history records."
				: `${records.length} record(s) (newest last):\n${lines.join("\n")}`;
			return {
				content: [{ type: "text" as const, text }],
				details: { records, count: records.length },
			};
		},
		renderCall(args, theme) {
			const peer = (args as any).peer;
			return new Text(
				theme.fg("toolTitle", theme.bold("coms_history")) + theme.fg("dim", peer ? ` ${peer}` : ""),
				0, 0,
			);
		},
		renderResult(result, options, theme) {
			const d = result.details as any;
			const rawText = extractMessageText(result.content);
			const summary = theme.fg("accent", `🕘 ${d?.count ?? 0} record(s)`);
			if (options.expanded) {
				return new Text(rawText ? `${summary}\n${rawText}` : summary, 0, 0);
			}
			const compact = new Text(summary, 0, 0);
			if (!rawText) return compact;
			return wrapHoverPreview(compact, {
				expanded: false,
				pinOnClick: false,
				maxLines: 14,
				theme,
				getPreview: () => buildPreviewTooltipContent(`coms_history (${d?.count ?? 0})`, rawText, { maxLines: 14, footerHint: "click or ctrl+o to expand" }),
			});
		},
	});

	registerPeerTool({
		name: "coms_get",
		label: "Coms Get",
		annotations: READ_ONLY_LOCAL_ANNOTATIONS,
		description:
			"Non-blocking poll of a pending coms_send reply. Returns status pending|complete|error and (when complete) the response.",
		parameters: Type.Object({
			msg_id: Type.String({ description: "msg_id returned by coms_send." }),
		}),
		async execute(_callId, params): Promise<AgentToolResult<ComsGetDetails>> {
			const entry = pendingReplies.get(params.msg_id);
			if (!entry) {
				return {
					content: [{ type: "text" as const, text: `coms_get: unknown msg_id ${params.msg_id}` }],
					details: { status: "error", error: "unknown msg_id" },
				};
			}
			if (entry.result) {
				const r = entry.result;
				const text = r.error
					? `coms_get: error — ${r.error}`
					: `coms_get: complete\n${typeof r.response === "string" ? r.response : JSON.stringify(r.response, null, 2)}`;
				return {
					content: [{ type: "text" as const, text }],
					details: { status: "complete", response: r.response, error: r.error ?? null, queued_msg_ids: r.queued_msg_ids ?? [] },
				};
			}
			// #924 §6: surface the latest progress signal, if any — it annotates
			// the pending reply and never resolves it.
			const progressText = entry.progress
				? ` — ${entry.progress.note} (at ${entry.progress.at})`
				: "";
			return {
				content: [{ type: "text" as const, text: `coms_get: pending${progressText}` }],
				details: { status: "pending", progress: entry.progress ?? null },
			};
		},
		renderCall(args, theme) {
			const id = (args as any).msg_id ?? "?";
			return new Text(
				theme.fg("toolTitle", theme.bold("coms_get ")) + theme.fg("warning", id),
				0, 0,
			);
		},
		renderResult(result, options, theme) {
			const d = result.details as any;
			const status = d?.status ?? "?";
			const color = status === "complete" ? "success" : status === "pending" ? "warning" : "error";
			const rawText = extractMessageText(result.content);
			if (options.expanded) {
				return new Text(rawText ? `${theme.fg(color, status)}\n${rawText}` : theme.fg(color, status), 0, 0);
			}
			const compact = new Text(theme.fg(color, status), 0, 0);
			if (!rawText) return compact;
			return wrapHoverPreview(compact, {
				expanded: false,
				pinOnClick: false,
				maxLines: 14,
				theme,
				getPreview: () => buildPreviewTooltipContent(`coms_get (${status})`, rawText, { maxLines: 14, footerHint: "click or ctrl+o to expand" }),
			});
		},
	});

	// ━━ coms queue management tools ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

	/** Send a queue_manage envelope to a peer. Only affects messages owned by this session. */
	async function sendQueueManage(target: { name: string; endpoint: string }, action: string, targetMsgId?: string, newContent?: string, previewId?: string): Promise<{ affected?: number; error?: string | null; preview?: unknown }> {
		if (!identity) throw new Error("coms not initialised");
		const ack = await sendEnvelope(target.endpoint, {
			type: "queue_manage",
			msg_id: ulid(),
			sender_session: identity.coms_session_id,
			sender_endpoint: identity.endpoint,
			hops: 0,
			timestamp: nowIso(),
			action,
			target_msg_id: targetMsgId,
			new_content: newContent,
			preview_id: previewId,
			sender_name: identity.name,
		});
		return { affected: ack?.affected, error: ack?.error, preview: ack?.preview };
	}

	async function runQueueManage(
		ref: string,
		action: QueueManageEnvelope["action"],
		opts: { targetMsgId?: string; newContent?: string; previewId?: string } = {},
	): Promise<{ target: RegistryEntry; affected?: number; preview?: unknown }> {
		const target = await resolveLiveTarget(ref);
		const result = await sendQueueManage(target, action, opts.targetMsgId, opts.newContent, opts.previewId);
		if (result.error) throw new Error(`coms_queue_${action} failed: ${result.error}`);
		return { target, affected: result.affected, preview: result.preview };
	}

	registerPeerTool({
		name: "coms_queue_inspect",
		label: "Coms Queue Inspect",
		annotations: READ_ONLY_LOCAL_ANNOTATIONS,
		description: "Preview your queued inbound messages on a peer before any irreversible recovery. Returns IDs, sender, target, age, FIFO position, and delivery state, never full message bodies. Pass preview_id to coms_queue_clear.",
		parameters: Type.Object({
			target: Type.String({ description: "Peer name or session_id." }),
		}),
		async execute(_callId, params) {
			const { target, preview: rawPreview } = await runQueueManage(params.target, "inspect");
			const preview = rawPreview as QueueRecoveryPreview | undefined;
			if (!preview || preview.outcome !== "supported" || !preview.previewId || !Array.isArray(preview.items)) {
				throw new Error("coms_queue_inspect failed: malformed preview");
			}
			log.info("recovery_inspect_requested", { target: target.name, previewId: preview.previewId, count: preview.items.length });
			const itemLines = preview.items.map(item =>
				`- id: ${item.id} | sender: ${item.sender} | target: ${item.target} | age_ms: ${item.ageMs} | position: ${item.position} | delivery_state: ${item.deliveryState}`,
			);
			return {
				content: [{
					type: "text" as const,
					text: [
						`coms_queue_inspect → ${target.name}`,
						"Review this preview before clearing. No message bodies are shown.",
						`preview_id: ${preview.previewId}`,
						`items: ${preview.items.length}`,
						...itemLines,
					].join("\n"),
				}],
				details: preview,
			};
		},
	});

	registerPeerTool({
		name: "coms_queue_delete",
		label: "Coms Queue Delete",
		annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
		description: "Irreversibly delete one of your messages shown by coms_queue_inspect. Only the owner may delete it.",
		parameters: Type.Object({
			target: Type.String({ description: "Peer name or session_id." }),
			msg_id: Type.String({ description: "The inspected msg_id to delete from the peer's queue." }),
			preview_id: Type.String({ description: "previewId returned by coms_queue_inspect for this peer." }),
		}),
		async execute(_callId, params) {
			const { target } = await runQueueManage(params.target, "delete", { targetMsgId: params.msg_id, previewId: params.preview_id });
			return { content: [{ type: "text" as const, text: `coms_queue_delete → ${target.name}\nmsg_id: ${params.msg_id}` }], details: undefined };
		},
	});

	registerPeerTool({
		name: "coms_queue_edit",
		label: "Coms Queue Edit",
		annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
		description: "Replace the content of your queued message on a peer. Only works on your own pending messages.",
		parameters: Type.Object({
			target: Type.String({ description: "Peer name or session_id." }),
			msg_id: Type.String({ description: "The msg_id to edit." }),
			new_content: Type.String({ description: "New prompt content to replace the existing message." }),
		}),
		async execute(_callId, params) {
			const { target } = await runQueueManage(params.target, "edit", { targetMsgId: params.msg_id, newContent: params.new_content });
			return { content: [{ type: "text" as const, text: `coms_queue_edit → ${target.name}\nmsg_id: ${params.msg_id}` }], details: undefined };
		},
	});

	registerPeerTool({
		name: "coms_queue_clear",
		label: "Coms Queue Clear",
		annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
		description: "Irreversibly clear only the messages shown by a preceding coms_queue_inspect preview. Ownership is enforced by the peer; untouched messages retain FIFO order.",
		parameters: Type.Object({
			target: Type.String({ description: "Peer name or session_id." }),
			preview_id: Type.String({ description: "previewId returned by coms_queue_inspect for this peer." }),
		}),
		async execute(_callId, params) {
			const { target, affected } = await runQueueManage(params.target, "clear", { previewId: params.preview_id });
			log.info("recovery_clear_requested", { target: target.name, affected: affected ?? 0 });
			return { content: [{ type: "text" as const, text: `coms_queue_clear → ${target.name}\ncleared: ${affected ?? 0}` }], details: { affected: affected ?? 0, preview_id: params.preview_id } };
		},
	});

	registerPeerTool({
		name: "coms_queue_prioritize",
		label: "Coms Queue Prioritize",
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		description: "Move your message to the front of a peer's queue. Only works on your own pending messages.",
		parameters: Type.Object({
			target: Type.String({ description: "Peer name or session_id." }),
			msg_id: Type.String({ description: "The msg_id to prioritize." }),
		}),
		async execute(_callId, params) {
			const { target } = await runQueueManage(params.target, "prioritize", { targetMsgId: params.msg_id });
			return { content: [{ type: "text" as const, text: `coms_queue_prioritize → ${target.name}\nmsg_id: ${params.msg_id}` }], details: undefined };
		},
	});

	function listLocalInboundQueue(): LocalQueueItem[] {
		const items: LocalQueueItem[] = [];
		const now = Date.now();
		if (currentInbound && !currentInbound.fulfilled) {
			items.push({
				id: currentInbound.msg_id,
				msg_id: currentInbound.msg_id,
				sender_name: currentInbound.sender_name,
				prompt: currentInbound.prompt,
				status: "processing",
				receivedAt: now,
			});
		}
		for (const ib of inboundQueue.values()) {
			if (ib.fulfilled) continue;
			if (currentInbound && ib.msg_id === currentInbound.msg_id) continue;
			items.push({
				id: ib.msg_id,
				msg_id: ib.msg_id,
				sender_name: ib.sender_name,
				prompt: ib.prompt,
				status: "pending",
				receivedAt: now,
			});
		}
		return items;
	}

	async function killLocalInboundQueueItem(
		msgId: string,
	): Promise<{ killed: true; msg_id: string; sender_name: string } | { killed: false }> {
		const ib =
			inboundQueue.get(msgId)
			?? (currentInbound?.msg_id === msgId ? currentInbound : undefined)
			?? bundledInbounds.find((b) => b.msg_id === msgId);
		if (!ib || ib.fulfilled) return { killed: false };
		const wasActive = currentInbound?.msg_id === msgId;
		const gen = sessionGeneration;
		ib.fulfilled = true;
		inboundQueue.delete(msgId);
		rememberClosedId(closedInboundMsgIds, msgId);
		let bundledToCancel: InboundContext[] = [];
		if (wasActive) {
			if ((ib.pendingSteers ?? 0) > 0) {
				rememberClosedId(closedSteerTargetIds, ib.msg_id);
			}
			currentInbound = null;
			inboundDelivered = false;
			bundledToCancel = bundledInbounds;
			bundledInbounds = [];
			pendingDrainAfterKill = true;
		} else {
			bundledInbounds = bundledInbounds.filter((b) => b.msg_id !== msgId);
		}
		maybeRefreshWidget();
		emitComsQueue();
		// Send error response to sender
		if (identity) {
			try {
				await sendEnvelope(ib.sender_endpoint, {
					type: "response", msg_id: ib.msg_id,
					sender_session: identity.coms_session_id, sender_endpoint: identity.endpoint,
					hops: 0, timestamp: nowIso(),
					response: null, error: "killed_by_user",
					queued_msg_ids: [],
				});
			} catch { /* best-effort */ }
			if (bundledToCancel.length > 0 && sessionGeneration === gen) {
				for (const b of bundledToCancel) rememberClosedId(closedInboundMsgIds, b.msg_id);
				fulfillBundledInbounds(bundledToCancel, identity, "killed_by_user");
			}
		}
		log.info("queue_kill", msgId, "sender", ib.sender_name, "wasActive", wasActive);
		// If killed between turns (agent idle), drain next queued inbound immediately;
		// if killed mid-turn, defer draining until agent_end so we never inject into the running turn.
		if (wasActive && !agentRunning && pendingDrainAfterKill && sessionGeneration === gen && !shuttingDown && identity) {
			pendingDrainAfterKill = false;
			await drainNextInbound({ bundle: true, onFail: "drop", ctx: currentCtx }, gen);
		}
		return { killed: true, msg_id: ib.msg_id, sender_name: ib.sender_name };
	}

	registerPeerTool({
		name: "coms_local_queue",
		label: "Coms Local Queue",
		annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
		description:
			"Inspect or kill messages in THIS session's own inbound coms queue (equivalent to /coms → q). Use action='list' to view processing and pending inbound messages, or action='kill' with msg_id to cancel one and notify the sender.",
		parameters: Type.Object({
			action: Type.Union([Type.Literal("list"), Type.Literal("kill")], {
				description: "'list' to view this session's inbound coms queue; 'kill' to cancel a queued message by msg_id.",
			}),
			msg_id: Type.Optional(Type.String({ description: "Inbound msg_id to cancel (required when action='kill')." })),
		}),
		async execute(_callId, params): Promise<{ content: { type: "text"; text: string }[]; details: Record<string, unknown> }> {
			if (params.action === "list") {
				const items = listLocalInboundQueue();
				log.debug("coms_local_queue_list", { count: items.length });
				if (items.length === 0) {
					return {
						content: [{ type: "text" as const, text: "No queued inbound coms messages." }],
						details: { action: "list", items: [] },
					};
				}
				const lines = items.map((item) => {
					const compact = item.prompt.replace(/\s+/g, " ").trim();
					const preview = compact.length > 160 ? `${compact.slice(0, 160)}…` : compact;
					return `- ${item.msg_id} | ${item.status} | from: ${item.sender_name} | ${preview}`;
				});
				return {
					content: [{ type: "text" as const, text: `Local inbound coms queue (${items.length}):\n${lines.join("\n")}` }],
					details: { action: "list", items },
				};
			}
			if (params.action === "kill") {
				const msgId = (params.msg_id ?? "").trim();
				if (!msgId) {
					return {
						content: [{ type: "text" as const, text: "Error: 'msg_id' is required when action is 'kill'." }],
						details: { action: "kill", killed: false },
					};
				}
				const res = await killLocalInboundQueueItem(msgId);
				if (!res.killed) {
					return {
						content: [{ type: "text" as const, text: `No queued inbound message found with msg_id "${msgId}".` }],
						details: { action: "kill", killed: false, msg_id: msgId },
					};
				}
				return {
					content: [{ type: "text" as const, text: `Killed inbound message ${res.msg_id} (from ${res.sender_name}).` }],
					details: { action: "kill", ...res },
				};
			}
			return {
				content: [{ type: "text" as const, text: `Unknown action "${String(params.action)}". Use "list" or "kill".` }],
				details: { ok: false },
			};
		},
	});

	registerPeerTool({
		name: "coms_tasks_create",
		label: "Coms Tasks Create",
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		description: "Create multiple tasks on a peer's task list. Automatically adds a 'Report completion to sender' task blocked by all created tasks, and sends a message to the peer to start working.",
		parameters: Type.Object({
			target: Type.String({ description: "Peer name or session_id." }),
			tasks: Type.Array(Type.Object({
				subject: Type.String({ description: "Brief task title" }),
				description: Type.String({ description: "Detailed task description" }),
			}), { description: "Tasks to create on the peer" }),
		}),
		async execute(_callId, params) {
			log.debug("coms_tasks_create_start", { target: params.target, count: params.tasks?.length ?? 0 });
			if (!identity) throw new Error("coms not initialised");
			if (!params.tasks || params.tasks.length === 0) throw new Error("coms_tasks_create requires at least one task");
			const target = await resolveLiveTarget(params.target);

			const createdBy = {
				type: "coms" as const,
				origin: identity.name,
				session: identity.coms_session_id,
				project: process.cwd(),
			};
			const meta: Record<string, any> = {};
			if (identity.endpoint) meta.sender_endpoint = identity.endpoint;

			try {
				const taskDefs = params.tasks.map(t => ({
					subject: t.subject,
					description: t.description,
					createdBy,
					metadata: { ...meta },
				}));

				// Route purely through pi-ws-server task.* RPC (zero local-disk fallback).
				const rpcList = await tryPeerTaskRpc<{ tasks?: any[] }>(target, "list", {});
				if (!rpcList.ok) {
					throw new Error(formatPeerTaskRpcError(target, rpcList.reason));
				}
				const existingTasks = Array.isArray(rpcList.result?.tasks) ? rpcList.result.tasks : [];
				const existingReport = existingTasks.find((t: any) =>
					t.createdBy?.session === identity!.coms_session_id &&
					t.subject === "Report completion to sender" &&
					t.status !== "completed" && t.status !== "deleted"
				);

				const createRes = await tryPeerTaskRpc<{ created?: any[] }>(target, "create", { tasks: taskDefs });
				if (!createRes.ok) {
					throw new Error(formatPeerTaskRpcError(target, createRes.reason));
				}
				const created: any[] = Array.isArray(createRes.result?.created) ? createRes.result.created : [];
				const createdIds: string[] = created.map((t: any) => String(t.id));

				try {
					if (existingReport) {
						const priorBlockedBy = Array.isArray(existingReport.blockedBy) ? [...existingReport.blockedBy] : [];
						const newBlockedBy = [...new Set([...priorBlockedBy, ...createdIds])];
						const updRes = await tryPeerTaskRpc(target, "update", {
							taskId: String(existingReport.id),
							fields: { blockedBy: newBlockedBy },
							callerSession: identity!.coms_session_id,
							enforceOwnership: true,
							blockInProgress: false,
						});
						if (!updRes.ok) throw new Error(formatPeerTaskRpcError(target, updRes.reason));
					} else {
						const repRes = await tryPeerTaskRpc<{ created?: any[] }>(target, "create", {
							tasks: [{
								subject: "Report completion to sender",
								description: `When all tasks are done, use coms_send to report back to ${identity!.name}.`,
								createdBy,
								blockedBy: createdIds,
								metadata: { ...meta },
							}],
						});
						if (!repRes.ok) throw new Error(formatPeerTaskRpcError(target, repRes.reason));
					}
				} catch (reportErr) {
					const idsToDelete = [...createdIds];
					if (!existingReport && createdIds.length > 0) {
						// Report-task creation may have succeeded on the peer before failing ambiguously (e.g. timeout);
						// best-effort check so any orphaned report task blocking createdIds is cleaned up too.
						try {
							const checkList = await tryPeerTaskRpc<{ tasks?: any[] }>(target, "list", {}, { timeoutMs: 2_000 });
							if (checkList.ok && Array.isArray(checkList.result?.tasks)) {
								const createdIdSet = new Set(createdIds);
								for (const t of checkList.result.tasks) {
									if (
										t?.createdBy?.session === identity!.coms_session_id &&
										t?.subject === "Report completion to sender" &&
										Array.isArray(t?.blockedBy) &&
										t.blockedBy.some((bid: unknown) => createdIdSet.has(String(bid)))
									) {
										const repId = String(t.id);
										if (!idsToDelete.includes(repId)) idsToDelete.push(repId);
									}
								}
							}
						} catch {
							// Best-effort probe; proceed with rolling back createdIds.
						}
					}
					let rollbackFailure: string | null = null;
					if (idsToDelete.length > 0) {
						try {
							const rollbackRes = await tryPeerTaskRpc(target, "delete", {
								taskIds: idsToDelete,
								callerSession: identity!.coms_session_id,
								enforceOwnership: true,
							});
							if (!rollbackRes.ok) {
								rollbackFailure = formatPeerTaskRpcError(target, rollbackRes.reason);
							}
						} catch (rollbackErr: any) {
							rollbackFailure = rollbackErr?.message ?? String(rollbackErr);
						}
						if (rollbackFailure) {
							log.warn("coms_tasks_create_rpc_rollback_failed", {
								target: target.name,
								taskIds: idsToDelete,
								error: rollbackFailure,
							});
						}
					}
					if (rollbackFailure) {
						const baseMsg = reportErr instanceof Error ? reportErr.message : String(reportErr);
						throw new Error(
							`${baseMsg} (rollback failed for tasks [${idsToDelete.join(", ")}]: ${rollbackFailure})`,
							{ cause: reportErr },
						);
					}
					throw reportErr;
				}
				const detailsExtra: Record<string, unknown> = { transport: "ws-hub" };

				if (created.length > 0 && !peerTaskSnapshots.has(target.coms_session_id)) {
					delegatedPendingTasks.set(
						target.coms_session_id,
						(delegatedPendingTasks.get(target.coms_session_id) ?? 0) + created.length,
					);
				}
				void refreshPeerTasksFromHub(target.coms_session_id).then((tasks) => {
					if (tasks !== null && !shuttingDown) evaluatePeerIdleWake(target.coms_session_id, { forceTaskCheck: true, skipFetch: true });
				});
				log.info("coms_tasks_create", created.length, "tasks on", target.name);

				// Auto-send message to peer to start working
				try {
					const msg_id = ulid();
					const env: PromptEnvelope = {
						type: "prompt",
						msg_id,
						sender_session: identity.coms_session_id,
						sender_endpoint: identity.endpoint,
						sender_name: identity.name,
						sender_cwd: identity.cwd,
						hops: 0,
						timestamp: nowIso(),
						prompt: `You have tasks to work on. Check TaskList and start.`,
						conversation_id: null,
						response_schema: null,
						tasks: null,
					};
					await sendEnvelope(target.endpoint, env);
					pendingReplies.set(msg_id, { target_session: target.coms_session_id, target_name: target.name, sent_at: Date.now() });
				} catch (e: any) {
					log.warn("coms_tasks_create_auto_prompt_failed", { target: target.name, error: e?.message ?? String(e) });
				}

				const lines = created.map((t: any) => `#${t.id}: ${t.subject}`);
				return {
					content: [{ type: "text" as const, text: `Created ${created.length} tasks on ${target.name}:\n${lines.join("\n")}` }],
					details: { target: target.name, count: created.length, taskIds: createdIds, ...detailsExtra },
				};
			} catch (e: any) {
				log.error("coms_tasks_create_failed", { target: target.name, error: e?.message ?? String(e) });
				throw new Error(`Failed to create tasks on ${target.name}: ${e?.message}`);
			}
		},
	});

	registerPeerTool({
		name: "coms_task_delete",
		label: "Coms Task Delete",
		annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
		description: "Delete a task from a peer's task list. Only works on tasks you created (createdBy match).",
		parameters: Type.Object({
			target: Type.String({ description: "Peer name or session_id." }),
			task_id: Type.String({ description: "Task ID to delete." }),
		}),
		async execute(_callId, params): Promise<AgentToolResult<ComsTaskDeleteDetails>> {
			log.debug("coms_task_delete_start", { target: params.target, taskId: params.task_id });
			if (!identity) throw new Error("coms not initialised");
			const target = await resolveLiveTarget(params.target);

			try {
				const rpcRes = await tryPeerTaskRpc<{ deleted?: boolean; blocked?: boolean; reason?: string }>(
					target,
					"delete",
					{
						taskId: params.task_id,
						callerSession: identity.coms_session_id,
						enforceOwnership: true,
						blockInProgress: true,
					},
				);
				if (!rpcRes.ok) {
					throw new Error(formatPeerTaskRpcError(target, rpcRes.reason));
				}
				if (rpcRes.result?.blocked) {
					return {
						content: [{ type: "text" as const, text: `Cannot delete task #${params.task_id} — task is in_progress. Wait for the peer to finish.` }],
						details: { blocked: true, reason: "in_progress" },
					};
				}
				if (!rpcRes.result?.deleted) {
					throw new Error(`Task #${params.task_id} could not be deleted`);
				}
				log.info("coms_task_delete", params.task_id, "on", target.name);
			} catch (e: any) {
				log.error("coms_task_delete_failed", { target: target.name, taskId: params.task_id, error: e?.message ?? String(e) });
				throw new Error(`Failed to delete task on ${target.name}: ${e?.message}`);
			}

			return {
				content: [{ type: "text" as const, text: `Task #${params.task_id} deleted from ${target.name}` }],
				details: { target: target.name, task_id: params.task_id },
			};
		},
	});

	registerPeerTool({
		name: "coms_task_list",
		label: "Coms Task List",
		annotations: READ_ONLY_LOCAL_ANNOTATIONS,
		description: "List tasks on a peer's task list without sending a message.",
		parameters: Type.Object({
			target: Type.String({ description: "Peer name or session_id." }),
		}),
		async execute(_callId, params) {
			log.debug("coms_task_list_start", { target: params.target });
			if (!identity) throw new Error("coms not initialised");
			const resolvedTarget = await resolveLiveTarget(params.target);

			try {
				const { target, tasks, transport } = await listPeerTasksByTarget(resolvedTarget);
				log.debug("coms_task_list", target.name, "tasks", tasks.length);

				if (tasks.length === 0) {
					return {
						content: [{ type: "text" as const, text: "No tasks found" }],
						details: {
							target: target.name,
							count: 0,
							taskIds: [] as string[],
							transport,
						},
					};
				}

				const taskById = new Map<string, any>(tasks.map((t: any) => [String(t.id), t]));
				const getTask = (id: string) => taskById.get(id);
				const statusOrder: Record<string, number> = { pending: 0, in_progress: 1, completed: 2 };
				const sorted = [...tasks].sort((a: any, b: any) => {
					const so = (statusOrder[a.status] ?? 0) - (statusOrder[b.status] ?? 0);
					if (so !== 0) return so;
					return Number(a.id) - Number(b.id);
				});
				const lines = sorted.map((t: any) => {
					let line = `#${t.id} [${t.status}] ${t.subject}`;
					if (t.owner) line += ` (${t.owner})`;
					if (t.blockedBy?.length > 0) {
						const blockers = openTaskBlockers(t, getTask);
						if (blockers.length > 0) line += ` [blocked by ${blockers.map((id: string) => "#" + id).join(", ")}]`;
					}
					return line;
				});
				return {
					content: [{ type: "text" as const, text: lines.join("\n") }],
					details: {
						target: target.name,
						count: sorted.length,
						taskIds: sorted.map((t: any) => String(t.id)),
						transport,
					},
				};
			} catch (e: any) {
				log.error("coms_task_list_failed", { target: resolvedTarget.name, error: e?.message ?? String(e) });
				throw new Error(`Failed to list tasks on ${resolvedTarget.name}: ${e?.message}`);
			}
		},
	});

	registerPeerTool({
		name: "coms_task_get",
		label: "Coms Task Get",
		annotations: READ_ONLY_LOCAL_ANNOTATIONS,
		description: "Get a specific task from a peer's task list without sending a message.",
		parameters: Type.Object({
			target: Type.String({ description: "Peer name or session_id." }),
			task_id: Type.String({ description: "Task ID to retrieve." }),
		}),
		async execute(_callId, params) {
			log.debug("coms_task_get_start", { target: params.target, taskId: params.task_id });
			if (!identity) throw new Error("coms not initialised");
			const target = await resolveLiveTarget(params.target);

			try {
				const rpcRes = await tryPeerTaskRpc<{ task?: any; openBlockedBy?: string[] }>(target, "get", {
					taskId: params.task_id,
				});
				if (!rpcRes.ok) {
					throw new Error(formatPeerTaskRpcError(target, rpcRes.reason));
				}
				const task: any = rpcRes.result?.task ?? null;
				const openBlockersList: string[] | null = Array.isArray(rpcRes.result?.openBlockedBy)
					? rpcRes.result.openBlockedBy
					: null;
				if (!task) throw new Error(`Task #${params.task_id} not found on ${target.name}`);

				log.debug("coms_task_get", target.name, "task", params.task_id);

				// Match local TaskGet format
				const desc = task.description || "(no description)";
				const lines: string[] = [`Task #${task.id}: ${task.subject}`, `Status: ${task.status}`];
				if (task.owner) lines.push(`Owner: ${task.owner}`);
				lines.push(`Description: ${desc}`);
				if (task.blockedBy?.length > 0) {
					const blockers = openBlockersList ?? task.blockedBy;
					if (blockers.length > 0) lines.push(`Blocked by: ${blockers.map((id: string) => "#" + id).join(", ")}`);
				}
				if (task.blocks?.length > 0) lines.push(`Blocks: ${task.blocks.map((id: string) => "#" + id).join(", ")}`);

				return {
					content: [{ type: "text" as const, text: lines.join("\n") }],
					details: undefined,
				};
			} catch (e: any) {
				log.error("coms_task_get_failed", { target: target.name, taskId: params.task_id, error: e?.message ?? String(e) });
				throw new Error(`Failed to get task from ${target.name}: ${e?.message}`);
			}
		},
	});

	registerPeerTool({
		name: "coms_task_update",
		label: "Coms Task Update",
		annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
		description: "Update a task on a peer's task list. Only works on tasks you created (createdBy match).",
		parameters: Type.Object({
			target: Type.String({ description: "Peer name or session_id." }),
			task_id: Type.String({ description: "The ID of the task to update" }),
			status: Type.Optional(Type.Unsafe({ type: "string", enum: ["pending", "in_progress", "completed", "deleted"], description: "New status for the task" })),
			subject: Type.Optional(Type.String({ description: "New subject for the task" })),
			description: Type.Optional(Type.String({ description: "New description for the task" })),
			activeForm: Type.Optional(Type.String({ description: "Present continuous form shown in spinner when in_progress" })),
			owner: Type.Optional(Type.String({ description: "New owner for the task" })),
			metadata: Type.Optional(Type.Record(Type.String(), Type.Any(), { description: "Metadata keys to merge into the task. Set a key to null to delete it." })),
			addBlocks: Type.Optional(Type.Array(Type.String(), { description: "Task IDs that this task blocks" })),
			addBlockedBy: Type.Optional(Type.Array(Type.String(), { description: "Task IDs that block this task" })),
		}),
		async execute(_callId, params) {
			log.debug("coms_task_update_start", { target: params.target, taskId: params.task_id });
			if (!identity) throw new Error("coms not initialised");
			const target = await resolveLiveTarget(params.target);

			try {
				const { target: _t, task_id: _tid, ...fields } = params;
				const rpcRes = await tryPeerTaskRpc<{
					task?: any;
					changedFields?: string[];
					warnings?: string[];
					blocked?: boolean;
				}>(target, "update", {
					taskId: params.task_id,
					fields,
					callerSession: identity.coms_session_id,
					enforceOwnership: true,
					blockInProgress: true,
				});
				if (!rpcRes.ok) {
					throw new Error(formatPeerTaskRpcError(target, rpcRes.reason));
				}
				if (rpcRes.result?.blocked) {
					return {
						content: [{ type: "text" as const, text: `Cannot update task #${params.task_id} — task is in_progress. Wait for the peer to finish.` }],
						details: { blocked: true, reason: "in_progress" },
					};
				}
				const result: any = rpcRes.result;

				const deletedByUpdate = fields.status === "deleted"
					&& Array.isArray(result?.changedFields)
					&& result.changedFields.includes("deleted");
				if (!result?.task && !deletedByUpdate) {
					throw new Error(`Task #${params.task_id} not found on ${target.name}`);
				}
				log.info("coms_task_update", params.task_id, "on", target.name, "fields", Object.keys(fields).join(","));

				const changedFields = result?.changedFields ?? [];
				const warnings = result?.warnings ?? [];
				let msg = `Updated task #${params.task_id} ${changedFields.join(", ")}`;
				if (warnings.length > 0) msg += ` (warning: ${warnings.join("; ")})`;
				return {
					content: [{ type: "text" as const, text: msg }],
					details: undefined,
				};
			} catch (e: any) {
				log.error("coms_task_update_failed", { target: target.name, taskId: params.task_id, error: e?.message ?? String(e) });
				throw new Error(`Failed to update task on ${target.name}: ${e?.message}`);
			}
		},
	});

	// Refresh currentCtx on before_agent_start so describe/workload lookups stay aligned
	// with orchestrator and pitasks re-keying on watched-session switches (#1337).
	// On a watched-session switch, defer writeLiveRegistry() to agent_start so orchestrator and
	// pitasks finish republishing their bridges before the registry snapshot and pi_session_id
	// update; on same-session turns, publish busy immediately (#1466).
	pi.on("before_agent_start" as any, (event: any, ctx?: ExtensionContext) => {
		const sessionChanged = Boolean(ctx && identity && resolveOwnPiSessionId(ctx) !== identity.pi_session_id);
		if (ctx) currentCtx = ctx;
		clearDeferredAsyncWatch();
		beforeAgentStartPending = true;
		syncBusyState(ctx, { syncRegistry: !sessionChanged, reason: "before_agent_start" });
		const activeCtx = ctx ?? currentCtx;
		if (!identity || !isHeadlessOrSupervisedPeer(activeCtx)) return;
		const liveActiveCtx = isLiveExtensionCtx(activeCtx) ? activeCtx : null;
		const opts = event?.systemPromptOptions;
		const sections = opts?.sections;
		if (opts?.forceSystemPrompt === undefined && sections && typeof sections === "object") {
			sections.coms_headless_peer = HEADLESS_PEER_ASK_USER_GUIDANCE;
			log.debug("headless_peer_guidance_injected", {
				target: "section",
				mode: liveActiveCtx?.mode ?? null,
				hasUI: liveActiveCtx?.hasUI ?? null,
				supervised: process.env.PI_COMS_SUPERVISED_PEER === "1",
			});
			return;
		}
		if (typeof event?.systemPrompt === "string") {
			log.debug("headless_peer_guidance_injected", {
				target: "systemPrompt",
				mode: liveActiveCtx?.mode ?? null,
				hasUI: liveActiveCtx?.hasUI ?? null,
				supervised: process.env.PI_COMS_SUPERVISED_PEER === "1",
			});
			return { systemPrompt: `${event.systemPrompt}\n\n${HEADLESS_PEER_ASK_USER_GUIDANCE}` };
		}
	});

	// ━━ Track agent running state for mixed-turn detection (#731) ━━━━━━━━━
	// Only mark as "user turn" if NO coms inbound is active (processingInbound false).
	// When processingInbound is true, the agent is running a coms followUp — not a user turn.
	pi.on("agent_start" as any, (_event: any, ctx?: ExtensionContext) => {
		const sessionChanged = Boolean(ctx && identity && resolveOwnPiSessionId(ctx) !== identity.pi_session_id);
		if (ctx) currentCtx = ctx;
		clearDeferredAsyncWatch();
		agentRunning = true;
		beforeAgentStartPending = false;
		agentRunningUserTurn = !processingInbound;
		lastTurnStopReason = null;
		comsSendCalledThisTurn.clear();
		userMessageDuringInbound = false;
		syncBusyState(ctx, { force: sessionChanged, reason: "agent_start" });
		log.debug("agent_start", "userTurn", agentRunningUserTurn, "processingInbound", processingInbound, "currentInbound", currentInbound?.msg_id ?? "null");
	});

	// ━━ message_start: track inbound delivery boundary & detect user interrupts (#741, #1226) ━━
	// When Pi actually pulls currentInbound into context (role "custom" with matching msg_id),
	// flip inboundDelivered = true and reset per-inbound turn flags. Only flag a user message
	// as interrupting the inbound once that inbound has actually been delivered.
	pi.on("message_start" as any, (event: any) => {
		const msg = event?.message;
		if (isClosedComsMessage(msg)) {
			log.info("closed_inbound_suppressed", msg?.details?.msg_id ?? msg?.details?.target_msg_id ?? "unknown");
			return;
		}
		if (isSupersededComsMessage(msg)) {
			log.info("superseded_inbound_suppressed", msg?.details?.msg_id ?? "unknown", "attempt", msg?.details?.inject_attempt ?? 0);
			return;
		}
		if (shuttingDown || !identity) return;
		if (currentInbound && msg?.role === "custom" && msg?.details?.msg_id === currentInbound.msg_id) {
			inboundDelivered = true;
			currentInbound.followUpQueued = false;
			const deliveryBridgeKey = resolveComsRecoverySessionKey(
				currentCtx,
				recoverySessionKey !== DEFAULT_BRIDGE_SESSION_KEY ? recoverySessionKey : undefined,
			);
			currentInbound.asyncBaselineIds = new Set(pendingAsyncAgentIds(deliveryBridgeKey));
			currentInbound.deferredAsyncFirstAt = undefined;
			clearDeferredAsyncWatch();
			if (pendingSettledAction?.kind === "reinject" && pendingSettledAction.inbound === currentInbound) {
				pendingSettledAction = null;
			}
			inboundSetDuringUserTurn = false;
			userMessageDuringInbound = false;
			agentRunningUserTurn = false;
			comsSendCalledThisTurn.clear();
			log.debug("inbound_delivered", currentInbound.msg_id, "from", currentInbound.sender_name);
			return;
		}
		if (
			currentInbound
			&& msg?.role === "custom"
			&& msg?.details?.steer === true
			&& msg?.details?.target_msg_id === currentInbound.msg_id
		) {
			currentInbound.pendingSteers = Math.max(0, (currentInbound.pendingSteers ?? 0) - 1);
			log.debug("steer_delivered", msg.details.msg_id, "into", currentInbound.msg_id, "remaining", currentInbound.pendingSteers);
			return;
		}
		if (isUserMessageDuringInbound(processingInbound && inboundDelivered, msg?.role)) {
			userMessageDuringInbound = true;
			log.info("user_message_during_inbound", currentInbound?.msg_id ?? "null");
		}
	});

	// ━━ context: strip closed/superseded COMS follow-ups before any LLM call (#1226, #1429, #1430) ━━
	// Pi retains queued followUp messages across cleanShutdown() and programmatic aborts.
	// Strip prompts/steers whose senders already received session_closed or were superseded by a
	// newer delivery attempt, and abort the turn when no live user/peer prompt remains.
	pi.on("context" as any, (event: any, ctx?: ExtensionContext) => {
		if (closedInboundMsgIds.size === 0 && closedSteerTargetIds.size === 0 && supersededInboundAttempts.size === 0) return;
		const msgs = Array.isArray(event?.messages) ? event.messages : null;
		if (!msgs || msgs.length === 0) return;
		const shouldStrip = (m: any) => isClosedComsMessage(m) || isSupersededComsMessage(m);
		const filtered = msgs.filter((m: any) => !shouldStrip(m));
		if (filtered.length === msgs.length) return;
		const lastBefore = msgs[msgs.length - 1];
		const lastAfter = filtered[filtered.length - 1];
		if (shouldStrip(lastBefore) && (!lastAfter || lastAfter.role === "assistant")) {
			log.info("closed_inbound_abort_turn", { removed: msgs.length - filtered.length });
			try { ctx?.abort?.(); } catch { /* best-effort */ }
		}
		return { messages: filtered };
	});

	// ━━ Inbound finalization: capture reply, dispatch response, drain FIFO (#1226) ━━
	async function finalizeCurrentInbound(
		ctx: ExtensionContext,
		assistantMessage?: any,
		opts: { streaming?: boolean; abortError?: string } = {},
	): Promise<void> {
		if (shuttingDown || !currentInbound || !identity || finalizingInbound) return;
		const gen = sessionGeneration;
		const ident = identity;
		const isStale = () => shuttingDown || sessionGeneration !== gen;
		const ownedMsgIds: string[] = [];
		finalizingInbound = true;
		try {
			const inbound = currentInbound;
			currentInbound = null;
			deferredRecoveryInboundId = null;
			deferredRecoveryCtx = null;
			deferredRecoveryMessage = undefined;
			deferredRecoveryMessages = undefined;
			clearDeferredAsyncWatch();
			inboundDelivered = false;
			agentRunningUserTurn = false;

			// ── Mixed-turn detection (#731, #741, #1226) ─────────────────────
			// Evaluated BEFORE comsSendCalledThisTurn so a coms_send during a
			// user-interrupted turn cannot silently drop the peer's response envelope.
			const hasMixedTurn = computeMixedTurn(inboundSetDuringUserTurn, userMessageDuringInbound);
			if (userMessageDuringInbound && !inboundSetDuringUserTurn) {
				log.info("mixed_turn_user_interrupt", inbound.msg_id);
			}
			inboundSetDuringUserTurn = false;
			userMessageDuringInbound = false;

			const MAX_MIXED_RETRIES = 2;
			if (hasMixedTurn) {
				comsSendCalledThisTurn.clear();
				const retries = inbound.mixedTurnRetries ?? 0;
				if (retries < MAX_MIXED_RETRIES) {
					// Re-inject the inbound for a clean dedicated turn.
					inbound.mixedTurnRetries = retries + 1;
					log.info("mixed_turn_reinject", inbound.msg_id, "retry", inbound.mixedTurnRetries, "from", inbound.sender_name);
					try {
						injectInbound(inbound, {
							header: `[NOTE: your previous reply was not captured because a user message arrived in the same turn. ` +
								`This is a re-injection — please reply to this peer message now.]`,
							streaming: opts.streaming,
							ctx,
						});
					} catch (err: any) {
						// Re-injection failed — send error response to peer, then FIFO drain remaining
						log.error("mixed_turn_reinject_failed", inbound.msg_id, err?.message);
						inbound.fulfilled = true;
						inboundQueue.delete(inbound.msg_id);
						finalizingMsgIds.add(inbound.msg_id);
						ownedMsgIds.push(inbound.msg_id);
						bundledInbounds = [];
						maybeRefreshWidget();
						currentInbound = null;
						inboundDelivered = false;
						const queuedIds: string[] = [];
						for (const i of inboundQueue.values()) if (!i.fulfilled && i !== inbound) queuedIds.push(i.msg_id);
						try {
							await sendEnvelope(inbound.sender_endpoint, {
								type: "response", msg_id: inbound.msg_id,
								sender_session: ident.coms_session_id, sender_endpoint: ident.endpoint,
								hops: 0, timestamp: nowIso(),
								response: null, error: "mixed_turn_conflict",
								queued_msg_ids: queuedIds,
							});
						} catch { /* best-effort */ }
						if (isStale()) return;
						await drainNextInbound({ bundle: false, onFail: "fail_orphans", streaming: opts.streaming, ctx }, gen);
						return;
					}
					// Re-injection succeeded — restore currentInbound (undelivered until message_start)
					currentInbound = inbound;
					inboundDelivered = false;
					return;
				}

				// Max retries exhausted — send error response to peer.
				log.warn("mixed_turn_exhausted", inbound.msg_id, "from", inbound.sender_name, "retries", retries);
				const queuedIds: string[] = [];
				for (const i of inboundQueue.values()) if (!i.fulfilled && i !== inbound) queuedIds.push(i.msg_id);
				inbound.fulfilled = true;
				inboundQueue.delete(inbound.msg_id);
				finalizingMsgIds.add(inbound.msg_id);
				ownedMsgIds.push(inbound.msg_id);
				bundledInbounds = [];
				maybeRefreshWidget();
				currentInbound = null;
				inboundDelivered = false;
				try {
					await sendEnvelope(inbound.sender_endpoint, {
						type: "response", msg_id: inbound.msg_id,
						sender_session: ident.coms_session_id, sender_endpoint: ident.endpoint,
						hops: 0, timestamp: nowIso(),
						response: null, error: "mixed_turn_conflict",
						queued_msg_ids: queuedIds,
					});
				} catch { /* best-effort */ }
				if (isStale()) return;

				await drainNextInbound({ bundle: false, onFail: "fail_orphans", streaming: opts.streaming, ctx }, gen);
				return;
			}
			// ── End mixed-turn detection ─────────────────────────────────────

			// Skip auto-capture if LLM already replied via coms_send to the same peer
			const sentDirectlyToSender = comsSendCalledThisTurn.has(inbound.sender_session);
			comsSendCalledThisTurn.clear();
			if (sentDirectlyToSender) {
				log.info("agent_end_skip_autocapture", inbound.msg_id, "coms_send called this turn", "sender", inbound.sender_name);
				inbound.fulfilled = true;
				inboundQueue.delete(inbound.msg_id);
				const bundled = bundledInbounds;
				bundledInbounds = [];
				fulfillBundledInbounds(bundled, ident);
				maybeRefreshWidget();
				await drainNextInbound({ bundle: false, onFail: "reset", streaming: opts.streaming, ctx }, gen);
				return;
			}

			const bundledIds = new Set(bundledInbounds.map(bi => bi.msg_id));

			let payload: any = null;
			let error: string | null = opts.abortError ?? null;
			if (!error) {
				// Extract assistant text from turn_end's message, falling back to session branch walk for agent_end.
				let lastAssistantText = "";
				if (assistantMessage && assistantMessage.role === "assistant") {
					lastAssistantText = extractAssistantText(assistantMessage);
				} else {
					for (const entry of ctx?.sessionManager?.getBranch?.() ?? []) {
						if (entry.type === "message" && entry.message.role === "assistant") {
							lastAssistantText = extractAssistantText(entry.message);
						}
					}
				}

				payload = lastAssistantText;
				if (inbound.response_schema && typeof inbound.response_schema === "object") {
					try {
						payload = JSON.parse(lastAssistantText);
					} catch {
						error = "response not valid JSON";
						payload = null;
					}
				}
			}

			// Use inline count instead of getPendingInboundCount() — `inbound` (local param)
			// differs from `currentInbound` (module-scoped, already null at this point).
			const queuedIds: string[] = [];
			for (const i of inboundQueue.values()) if (!i.fulfilled && i !== inbound && !bundledIds.has(i.msg_id)) queuedIds.push(i.msg_id);
			const respEnv: ResponseEnvelope = {
				type: "response",
				msg_id: inbound.msg_id,
				sender_session: ident.coms_session_id,
				sender_endpoint: ident.endpoint,
				sender_name: ident.name,
				project: ident.project,
				hops: 0,
				timestamp: nowIso(),
				response: payload,
				error,
				queued_msg_ids: queuedIds,
			};
			// Compute your_pending at the last moment before send
			respEnv.your_pending = getSenderPending(inbound.sender_session, inbound.msg_id).filter(p => !bundledIds.has(p.msg_id));

			// Claim ownership before awaiting I/O so cleanShutdown cannot emit a conflicting
			// session_closed envelope for this msg_id while its normal reply is in flight (#1226).
			inbound.fulfilled = true;
			inboundQueue.delete(inbound.msg_id);
			finalizingMsgIds.add(inbound.msg_id);
			ownedMsgIds.push(inbound.msg_id);

			const outboxEntry: PendingReplyOutboxEntry = {
				msg_id: inbound.msg_id,
				owner_session: ident.coms_session_id,
				sender_endpoint: inbound.sender_endpoint,
				sender_session: inbound.sender_session,
				sender_name: inbound.sender_name,
				project: ident.project,
				envelope: { ...respEnv, buffered_offline: true },
				queued_at: nowIso(),
			};
			let replyAccepted = false;
			let shouldBuffer = false;
			let permanentFailureReason: string | null = null;
			try {
				const replyRes = await sendEnvelope(inbound.sender_endpoint, respEnv);
				replyAccepted = isReplyAcceptedResult(replyRes);
				if (replyAccepted) {
					deliveredOutboxMsgIds.add(inbound.msg_id);
					while (deliveredOutboxMsgIds.size > 200) {
						const oldest = deliveredOutboxMsgIds.values().next().value;
						if (oldest !== undefined) deliveredOutboxMsgIds.delete(oldest);
					}
					log.debug("outbound_response", inbound.msg_id, "error", error);
					appendComsHistory({
						direction: "response_out",
						msg_id: inbound.msg_id,
						peer: inbound.sender_name,
						...(resolveVerifiedPeerProject(inbound.sender_session) ? { peer_project: resolveVerifiedPeerProject(inbound.sender_session) } : {}),
						preview: truncatePreview(typeof payload === "string" ? payload : JSON.stringify(payload ?? "")),
						status: error ? `error: ${error}` : ((replyRes as any)?.queued ? "queued_on_hub" : "replied"),
						error: error,
					});
				} else if (isRetriableReplyRejection(replyRes)) {
					shouldBuffer = true;
					log.warn("outbound_response_deferred_to_outbox", {
						msgId: inbound.msg_id,
						reason: (replyRes as any)?.reason ?? "unaccepted",
					});
				} else {
					permanentFailureReason = typeof (replyRes as any)?.reason === "string"
						? String((replyRes as any).reason)
						: "reply_rejected";
					log.error("outbound_response_failed", inbound.msg_id, permanentFailureReason);
				}
			} catch (e: any) {
				const errMsg = e?.message ?? String(e);
				const intentionalShutdownClose = shuttingDown && /client closed/i.test(errMsg);
				if (!intentionalShutdownClose && isRetriableReplyError(e)) {
					shouldBuffer = true;
					log.warn("outbound_response_buffered_offline", {
						msgId: inbound.msg_id,
						error: errMsg,
					});
				} else {
					permanentFailureReason = errMsg;
					log.error("outbound_response_failed", inbound.msg_id, errMsg);
				}
			}
			if (!replyAccepted && shouldBuffer) {
				const persisted = enqueuePendingReplyOutbox(outboxEntry, resolvePendingRepliesOutboxPath(), {
					onEvicted: (evicted) => {
						for (const ev of evicted) {
							appendComsHistory({
								direction: "response_out",
								msg_id: ev.msg_id,
								peer: ev.sender_name,
								...(ev.project ? { peer_project: ev.project } : {}),
								preview: truncatePreview(
									typeof ev.envelope?.response === "string"
										? ev.envelope.response
										: JSON.stringify(ev.envelope?.response ?? ""),
								),
								status: "outbox_evicted",
								error: "outbox_capacity_exceeded",
							});
						}
					},
				});
				if (!persisted) {
					log.error("outbound_response_outbox_persist_failed", {
						msgId: inbound.msg_id,
						sender: inbound.sender_name,
					});
				}
				appendComsHistory({
					direction: "response_out",
					msg_id: inbound.msg_id,
					peer: inbound.sender_name,
					...(resolveVerifiedPeerProject(inbound.sender_session) ? { peer_project: resolveVerifiedPeerProject(inbound.sender_session) } : {}),
					preview: truncatePreview(typeof payload === "string" ? payload : JSON.stringify(payload ?? "")),
					status: persisted ? "buffered_offline" : "outbox_persist_failed",
					error: persisted ? error : (error ?? "outbox_persist_failed"),
				});
			} else if (!replyAccepted && permanentFailureReason) {
				appendComsHistory({
					direction: "response_out",
					msg_id: inbound.msg_id,
					peer: inbound.sender_name,
					...(resolveVerifiedPeerProject(inbound.sender_session) ? { peer_project: resolveVerifiedPeerProject(inbound.sender_session) } : {}),
					preview: truncatePreview(typeof payload === "string" ? payload : JSON.stringify(payload ?? "")),
					status: `error: ${permanentFailureReason}`,
					error: permanentFailureReason,
				});
			}

			// Abort continuation if shutdown or session restart happened while awaiting I/O.
			if (isStale()) return;

			const bundled = bundledInbounds;
			bundledInbounds = [];
			fulfillBundledInbounds(bundled, ident, opts.abortError ?? "bundled");

			maybeRefreshWidget();

			await drainNextInbound({ bundle: true, onFail: "drop", streaming: opts.streaming, ctx }, gen);
		} finally {
			for (const id of ownedMsgIds) finalizingMsgIds.delete(id);
			if (sessionGeneration === gen) {
				finalizingInbound = false;
			}
		}
	}

	// ━━ turn_end: finalize delivered inbound on zero-tool-call completion (#1226) ━━
	// Prevents queued followUp messages (async-agent results, coms responses) from
	// starving agent_end and wedging the inbound FIFO queue indefinitely.
	pi.on("turn_end" as any, async (event: any, ctx: ExtensionContext) => {
		const msg = event?.message;
		if (msg?.role === "assistant" && typeof msg.stopReason === "string") {
			lastTurnStopReason = msg.stopReason;
		}
		if (shuttingDown || !identity || !currentInbound || !inboundDelivered || finalizingInbound) return;
		if (msg && msg.role !== "assistant") return;
		// Let agent_end handle aborted/errored turns (runLoop exits immediately after turn_end).
		if (msg?.stopReason === "error" || msg?.stopReason === "aborted") return;
		const activeRecoveryKey = resolveComsRecoverySessionKey(
			ctx,
			recoverySessionKey !== DEFAULT_BRIDGE_SESSION_KEY ? recoverySessionKey : undefined,
		);
		if (hasStreamLoopAborted(activeRecoveryKey)) return;
		if (shouldDeferForMalformedRecovery(msg ? [msg] : [], activeRecoveryKey)) {
			log.debug("turn_end_defer_for_recovery", currentInbound.msg_id);
			return;
		}
		const toolResults = Array.isArray(event?.toolResults) ? event.toolResults : [];
		const hasToolCalls = Array.isArray(msg?.content) && msg.content.some((b: any) => b && b.type === "toolCall");
		if (toolResults.length > 0 || hasToolCalls) return;
		// Defer while mid-turn followUp steers targeting this inbound have not yet been delivered;
		// Pi delivers follow-ups right after a zero-tool-call turn_end.
		if ((currentInbound.pendingSteers ?? 0) > 0) {
			log.debug("turn_end_defer_pending_steer", currentInbound.msg_id, "pendingSteers", currentInbound.pendingSteers);
			return;
		}
		// Defer while inbound-spawned non-fire-and-forget async subagents have pending results
		// so intermediate "Spawned ... waiting for results" turns are not sent as the final reply (#1986).
		// Skip deferral if the peer already replied directly to this sender via coms_send.
		if (!comsSendCalledThisTurn.has(currentInbound.sender_session)) {
			const runningAsyncCount = countRunningAsyncAgents(activeRecoveryKey, currentInbound.asyncBaselineIds);
			if (runningAsyncCount > 0) {
				armDeferredAsyncWatch(currentInbound, ctx, activeRecoveryKey);
				log.info("turn_end_deferred_for_running_async_agents", currentInbound.msg_id, "runningAsyncCount", runningAsyncCount);
				return;
			}
		}
		log.info("turn_end_finalize", currentInbound.msg_id, "stopReason", msg?.stopReason ?? "unknown");
		await finalizeCurrentInbound(ctx, msg, { streaming: true });
	});

	function resolveAgentEndStopReason(event: any): string | null {
		const msgs = Array.isArray(event?.messages) ? event.messages : null;
		if (msgs) {
			for (let i = msgs.length - 1; i >= 0; i--) {
				const m = msgs[i];
				if (m?.role === "assistant" && typeof m.stopReason === "string") {
					return m.stopReason;
				}
			}
		}
		return lastTurnStopReason;
	}

	function reinjectUndeliveredInbound(
		inbound: InboundContext,
		ctx: ExtensionContext | null | undefined,
		opts: { streaming?: boolean } = {},
	): boolean {
		const retries = inbound.undeliveredRetries ?? 0;
		inbound.undeliveredRetries = retries + 1;
		inbound.followUpQueued = false;
		const nextAttempt = (inbound.injectAttempt ?? 0) + 1;
		inbound.injectAttempt = nextAttempt;
		rememberSupersededAttempt(inbound.msg_id, nextAttempt);
		for (const b of bundledInbounds) {
			b.injectAttempt = Math.max(b.injectAttempt ?? 0, nextAttempt);
			rememberSupersededAttempt(b.msg_id, b.injectAttempt);
		}
		log.warn("agent_end_undelivered_reinject", inbound.msg_id, "retry", inbound.undeliveredRetries, "attempt", nextAttempt, "from", inbound.sender_name);
		try {
			if (bundledInbounds.length > 0) {
				const senderPending = [inbound, ...bundledInbounds];
				const bundle = buildBundledContent(inbound.sender_name, senderPending);
				injectInbound(inbound, {
					bundled: { ...bundle, ids: senderPending.map(i => i.msg_id), attempt: nextAttempt },
					streaming: opts.streaming,
					ctx,
				});
			} else {
				injectInbound(inbound, { streaming: opts.streaming, ctx });
			}
			currentInbound = inbound;
			inboundDelivered = false;
			emitComsQueue();
			return true;
		} catch (err: any) {
			log.error("agent_end_undelivered_reinject_failed", inbound.msg_id, err?.message);
			return false;
		}
	}

	async function abortUndeliveredInboundAndDrain(
		inbound: InboundContext,
		ident: NonNullable<typeof identity>,
		ctx: ExtensionContext | null | undefined,
		gen: number,
		retries: number,
	): Promise<void> {
		log.warn("agent_end_undelivered_aborted", inbound.msg_id, "from", inbound.sender_name, "retries", retries);
		inbound.fulfilled = true;
		inboundQueue.delete(inbound.msg_id);
		rememberClosedId(closedInboundMsgIds, inbound.msg_id);
		finalizingMsgIds.add(inbound.msg_id);
		bundledInbounds = [];
		maybeRefreshWidget();
		emitComsQueue();
		const queuedIds: string[] = [];
		for (const i of inboundQueue.values()) if (!i.fulfilled && i !== inbound) queuedIds.push(i.msg_id);
		try {
			await sendEnvelope(inbound.sender_endpoint, {
				type: "response",
				msg_id: inbound.msg_id,
				sender_session: ident.coms_session_id,
				sender_endpoint: ident.endpoint,
				hops: 0,
				timestamp: nowIso(),
				response: null,
				error: "aborted",
				queued_msg_ids: queuedIds,
			});
		} catch { /* best-effort */ } finally {
			finalizingMsgIds.delete(inbound.msg_id);
		}
		if (shuttingDown || sessionGeneration !== gen) return;
		if (queuedIds.length > 0 && isPiStreaming(ctx)) {
			pendingSettledAction = { kind: "drain", gen, ctx };
			log.debug("agent_end_drain_defer_settled", { queued: queuedIds.length });
			return;
		}
		await drainNextInbound({ bundle: true, onFail: "fail_orphans", ctx }, gen);
	}

	// ━━ agent_end: safety net for delivered & aborted-before-delivery inbounds ━━
	pi.on("agent_end", async (event, ctx) => {
		agentRunning = false;
		beforeAgentStartPending = false;
		syncBusyState(ctx, { reason: "agent_end" });
		const stopReason = resolveAgentEndStopReason(event);
		lastTurnStopReason = null;
		log.info("agent_end_enter", "currentInbound", currentInbound?.msg_id ?? "null", "delivered", inboundDelivered, "identity", !!identity, "processingInbound", processingInbound);
		if (finalizingInbound) {
			log.debug("agent_end_skip_finalizing");
			return;
		}
		if (!currentInbound || !identity) {
			const shouldDrainKilled = Boolean(identity && !shuttingDown && pendingDrainAfterKill);
			pendingDrainAfterKill = false;
			// Drain any orphaned inbounds — can't send responses without identity,
			// but must clear the queue to prevent permanent buildup
			if (!identity) {
				for (const [id, ib] of inboundQueue) {
					ib.fulfilled = true;
					inboundQueue.delete(id);
				}
				currentInbound = null;
				bundledInbounds = [];
			}
			inboundDelivered = false;
			agentRunningUserTurn = false;
			inboundSetDuringUserTurn = false;
			userMessageDuringInbound = false;
			comsSendCalledThisTurn.clear();
			if (shouldDrainKilled) {
				const gen = sessionGeneration;
				log.info("agent_end_drain_after_kill");
				await drainNextInbound({ bundle: true, onFail: "drop", ctx }, gen);
				return;
			}
			setProcessingInbound(false);
			log.debug("agent_end_early", "currentInbound", currentInbound?.msg_id ?? "null", "processingInbound", processingInbound);
			return;
		}

		if (inboundDelivered) {
			const activeRecoveryKey = resolveComsRecoverySessionKey(
				ctx,
				recoverySessionKey !== DEFAULT_BRIDGE_SESSION_KEY ? recoverySessionKey : undefined,
			);
			if (activeRecoveryKey !== recoverySessionKey) {
				subscribeMalformedRecoveryAborted(activeRecoveryKey);
				syncHasBusyComsPeersBridge(activeRecoveryKey);
			}
			if (consumeStreamLoopAborted(activeRecoveryKey)) {
				log.warn("agent_end_stream_loop_aborted", currentInbound.msg_id);
				await finalizeCurrentInbound(ctx, undefined, { abortError: "stream_repetition_loop_aborted" });
				return;
			}
			if (shouldDeferForMalformedRecovery((event as any)?.messages, activeRecoveryKey)) {
				const msgs = Array.isArray((event as any)?.messages) ? (event as any).messages : [];
				let lastAssistant: any = undefined;
				for (let i = msgs.length - 1; i >= 0; i -= 1) {
					if (msgs[i]?.role === "assistant") { lastAssistant = msgs[i]; break; }
				}
				deferredRecoveryInboundId = currentInbound.msg_id;
				deferredRecoveryCtx = ctx;
				deferredRecoveryMessage = lastAssistant;
				deferredRecoveryMessages = (event as any)?.messages;
				log.info("agent_end_deferred_for_malformed_recovery", currentInbound.msg_id);
				return;
			}
			// Defer while inbound-spawned non-fire-and-forget async subagents have pending results
			// (unless aborted or already answered directly via coms_send), keeping currentInbound
			// active and processingInbound = true until the real final turn or settlement (#1986).
			if (stopReason !== "aborted" && !comsSendCalledThisTurn.has(currentInbound.sender_session)) {
				const runningAsyncCount = countRunningAsyncAgents(activeRecoveryKey, currentInbound.asyncBaselineIds);
				if (runningAsyncCount > 0) {
					armDeferredAsyncWatch(currentInbound, ctx, activeRecoveryKey);
					log.info("agent_end_deferred_for_running_async_agents", currentInbound.msg_id, "runningAsyncCount", runningAsyncCount);
					return;
				}
			}
			await finalizeCurrentInbound(ctx);
			return;
		}

		// #1429: An undelivered inbound (direct-run OR queued as followUp) reached agent_end
		// without Pi emitting message_start. On abort (e.g. Esc clears Pi's followUp queue)
		// or any completed turn finishing without delivering it, never return early forever
		// with processingInbound = true. Clear followUpQueued and enter bounded recovery:
		// re-inject once (deferred to agent_settled while Pi is still settling so it starts a
		// fresh run), or fail with "aborted" and drain FIFO so idle cannot stay wedged.
		const gen = sessionGeneration;
		const ident = identity;
		const inbound = currentInbound;
		const wasFollowUpQueued = inbound.followUpQueued === true;
		inbound.followUpQueued = false;
		agentRunningUserTurn = false;
		inboundSetDuringUserTurn = false;
		userMessageDuringInbound = false;
		comsSendCalledThisTurn.clear();

		if (wasFollowUpQueued) {
			log.warn("agent_end_followup_lost", inbound.msg_id, "from", inbound.sender_name, "stopReason", stopReason ?? "unknown");
		}

		const MAX_UNDELIVERED_RETRIES = 1;
		const retries = inbound.undeliveredRetries ?? 0;
		if (retries < MAX_UNDELIVERED_RETRIES) {
			if (isPiStreaming(ctx)) {
				pendingSettledAction = { kind: "reinject", inbound, gen, ctx };
				log.info("agent_end_undelivered_defer_settled", inbound.msg_id, "from", inbound.sender_name, "stopReason", stopReason ?? "unknown");
				return;
			}
			currentInbound = null;
			inboundDelivered = false;
			if (reinjectUndeliveredInbound(inbound, ctx)) return;
		}

		pendingSettledAction = null;
		currentInbound = null;
		inboundDelivered = false;
		await abortUndeliveredInboundAndDrain(inbound, ident, ctx, gen, retries);
	});

	// ━━ agent_settled: run deferred undelivered re-inject / FIFO drain once Pi is idle (#1429) ━━
	pi.on("agent_settled" as any, async (_event: any, ctx?: ExtensionContext) => {
		agentRunning = false;
		beforeAgentStartPending = false;
		syncBusyState(ctx, { reason: "agent_settled" });
		const action = pendingSettledAction;
		pendingSettledAction = null;
		if (!action) return;
		if (shuttingDown || !identity || sessionGeneration !== action.gen) return;
		const useCtx = ctx ?? action.ctx ?? currentCtx;
		if (action.kind === "reinject") {
			if (currentInbound !== action.inbound || inboundDelivered || action.inbound.fulfilled) return;
			currentInbound = null;
			inboundDelivered = false;
			if (reinjectUndeliveredInbound(action.inbound, useCtx, { streaming: false })) return;
			const retries = action.inbound.undeliveredRetries ?? 0;
			await abortUndeliveredInboundAndDrain(action.inbound, identity, useCtx, action.gen, retries);
			return;
		}
		if (action.kind === "drain") {
			if (currentInbound !== null) return;
			await drainNextInbound({ bundle: true, onFail: "fail_orphans", streaming: false, ctx: useCtx }, action.gen);
		}
	});

	// ━━ #968 part C: pidash browser bridge ─━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
	// Peer list + messaging from the browser, routed through the SAME
	// resolveTarget/deliverPrompt path as coms_send — identical delivery
	// semantics, browser is just another transport.
	function emitComsPeers(): void {
		if (options.onPeersChanged) {
			try { options.onPeersChanged(); } catch { /* ignore */ }
			return;
		}
		try {
			pi.events.emit("pidash:coms-peers", buildComsPeersPayload(
				peerCards.values(),
				identity ? { name: identity.name, purpose: identity.purpose, project: identity.project } : null,
			));
		} catch { /* pidash not loaded */ }
	}
	let lastEmittedQueueKey = "";
	function listPendingOutboundQueue(): Array<{
		msg_id: string;
		target_name: string;
		target_project?: string;
		created_at?: string;
		status: "pending";
	}> {
		const out: Array<{
			msg_id: string;
			target_name: string;
			target_project?: string;
			created_at?: string;
			status: "pending";
		}> = [];
		for (const [msg_id, entry] of pendingReplies.entries()) {
			if (entry.internal || entry.result) continue;
			out.push({
				msg_id,
				target_name: entry.target_name || "unknown",
				...(entry.target_project ? { target_project: entry.target_project } : {}),
				...(entry.created_at
					? { created_at: entry.created_at }
					: typeof entry.sent_at === "number"
						? { created_at: new Date(entry.sent_at).toISOString() }
						: {}),
				status: "pending",
			});
		}
		return out;
	}
	function emitComsQueue(force = false, requestId?: string): void {
		try {
			const items = listLocalInboundQueue();
			const outbound = listPendingOutboundQueue();
			const key = `${identity ? 1 : 0}|${items.map((i) => `${i.msg_id}:${i.status}`).join(",")}|${outbound.map((o) => o.msg_id).join(",")}`;
			if (!force && !requestId && key === lastEmittedQueueKey) return;
			lastEmittedQueueKey = key;
			pi.events.emit("pidash:coms-queue", {
				items,
				outbound,
				active: identity !== null,
				...(requestId ? { requestId } : {}),
			});
		} catch { /* pidash not loaded */ }
	}
	if (!options.onPeersChanged) {
		pi.events.on("pidash:coms-peers-request", () => emitComsPeers());
	}
	pi.events.on("pidash:coms-queue-request", (data: unknown) => {
		const req = data as { requestId?: string } | undefined;
		emitComsQueue(true, typeof req?.requestId === "string" ? req.requestId : undefined);
	});
	pi.events.on("pidash:coms-queue-kill", async (data: unknown) => {
		const d = data as { requestId?: string; msg_id?: string };
		const msgId = typeof d?.msg_id === "string" ? d.msg_id.trim() : "";
		if (!msgId) {
			pi.events.emit("pidash:coms-queue-kill-result", {
				requestId: d?.requestId,
				ok: false,
				error: "msg_id required",
			});
			return;
		}
		try {
			const res = await killLocalInboundQueueItem(msgId);
			if (res.killed) {
				log.info("pidash_coms_queue_kill", { msg_id: res.msg_id, sender: res.sender_name });
				pi.events.emit("pidash:coms-queue-kill-result", {
					requestId: d?.requestId,
					ok: true,
					msg_id: res.msg_id,
					sender_name: res.sender_name,
				});
			} else {
				log.debug("pidash_coms_queue_kill_missing", { msg_id: msgId });
				pi.events.emit("pidash:coms-queue-kill-result", {
					requestId: d?.requestId,
					ok: false,
					msg_id: msgId,
					error: `queued message not found: ${msgId}`,
				});
			}
		} catch (e) {
			const error = e instanceof Error ? e.message : String(e);
			log.warn("pidash_coms_queue_kill_failed", { msg_id: msgId, error });
			pi.events.emit("pidash:coms-queue-kill-result", {
				requestId: d?.requestId,
				ok: false,
				msg_id: msgId,
				error,
			});
		} finally {
			emitComsQueue(true);
		}
	});
	pi.events.on("pidash:coms-send", async (data: unknown) => {
		const d = data as { requestId?: string; target?: string; project?: string; prompt?: string; steer?: boolean; priority?: boolean };
		if (!d?.target || !d?.prompt) {
			pi.events.emit("pidash:coms-send-result", { requestId: d?.requestId, ok: false, error: "target and prompt required" });
			return;
		}
		try {
			if (!identity) throw new Error("coms not initialised");
			let target: RegistryEntry | null = null;
			let targetProject: string | undefined;
			if (typeof d.project === "string" && d.project.trim()) {
				const resolved = await resolveUserTarget(d.target, d.project.trim());
				if (!resolved.target) throw new Error(resolved.error ?? `peer not found: ${d.target}`);
				target = resolved.target;
				targetProject = resolved.project;
			} else {
				target = await resolveTarget(d.target);
			}
			if (!target) throw new Error(`peer not found: ${d.target}`);
			const { msg_id } = await deliverPrompt(target, {
				prompt: d.prompt,
				...(d.steer ? { steer: true } : {}),
				...(d.priority ? { priority: true } : {}),
				...(targetProject ? { targetProject } : {}),
			});
			log.info("pidash_coms_send", { target: target.name, project: targetProject ?? identity.project, msg_id, steer: !!d.steer });
			pi.events.emit("pidash:coms-send-result", { requestId: d.requestId, ok: true, msg_id, target: target.name });
		} catch (e) {
			const error = e instanceof Error ? e.message : String(e);
			log.warn("pidash_coms_send_failed", { target: d.target, error });
			pi.events.emit("pidash:coms-send-result", { requestId: d.requestId, ok: false, error });
		}
	});

	// ━━ Local inbound queue overlay (opened from /coms via `q`) ━━━━━━━━━━━
	const openQueueOverlay = async (_args: string, ctx: any): Promise<void> => {
		if (!identity) {
			try { ctx?.ui?.notify?.("📡 coms not active — no queue. Activate coms with coms_start first.", "info"); } catch { /* ignore */ }
			return;
		}
		await openListDetailOverlay(ctx, {
			emptyMessage: "No queued coms messages.",
			listSpec: {
				title: "Coms Queue",
				countLabel: (items) => `${items.length} message${items.length === 1 ? "" : "s"}`,
				borderTitle: (items) => {
					const processing = items.filter(i => i.status === "processing").length;
					return `queue · ${processing} processing / ${items.length}`;
				},
				footerHints: "↑↓/jk select · Space multi-select · Enter view · x kill · Esc back",
				listItems: listLocalInboundQueue,
				rowParts: (item, theme) => {
					const shortId = item.msg_id.length > 8 ? item.msg_id.slice(-8) : item.msg_id;
					const preview = item.prompt.length > 40 ? `${item.prompt.slice(0, 40)}…` : item.prompt;
					const statusColor = item.status === "processing" ? "warning" : "dim";
					return {
						glyph: item.status === "processing" ? theme.fg("warning", "■") : theme.fg("dim", "○"),
						title: item.sender_name,
						idLabel: theme.fg("dim", shortId),
						rightParts: [
							theme.fg("dim", preview),
							theme.fg(statusColor, item.status),
						],
					};
				},
				selectable: true,
				onX: (item) => { void killLocalInboundQueueItem(item.id); },
				onXSelected: (items) => {
					log.info("queue_bulk_kill", { count: items.length });
					// Kill pending items first so killing an active item never drains a selected pending item.
					const ordered = [...items].sort((a, b) => (a.status === "pending" ? 0 : 1) - (b.status === "pending" ? 0 : 1));
					for (const item of ordered) void killLocalInboundQueueItem(item.id);
				},
			},
			createDetail: (item, tui, theme, done) => {
				return new OverlayScrollDetail(tui, theme, {
					followTail: false,
					emptyBody: "(no prompt)",
					footerHints: "↑↓/jk scroll · x kill · Esc back",
					onX: () => {
						void killLocalInboundQueueItem(item.id);
						return true;
					},
					getHeader: (t) => {
						const shortId = item.msg_id.length > 8 ? item.msg_id.slice(-8) : item.msg_id;
						return (
							t.fg("accent", t.bold(item.sender_name)) +
							t.fg("dim", ` · ${shortId}`) +
							t.fg("muted", ` · ${item.status}`)
						);
					},
					getBodyLines: () => item.prompt.split("\n"),
				}, done);
			},
		});
	};

	// ━━ Clean shutdown ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
	let shuttingDown = false;
	let shutdownPromise: Promise<void> | null = null;
	let rpcShutdownPromise: Promise<boolean> | null = null;
	const pendingShutdownAcks = new Set<Promise<void>>();
	let nonReloadStopReason: string | null = null;

	/** Best-effort persist own piSessionId to our supervision record on `pi-ws-server` so `/coms` `r` revive can resume after graceful self-exit (#1934). */
	async function persistOwnSessionForRevive(ident: typeof identity): Promise<void> {
		if (process.env.PI_COMS_SUPERVISED_PEER !== "1" || !ident?.pi_session_id) return;
		const inContainer = Boolean(process.env.container);
		const payload = {
			name: ident.name,
			project: ident.project,
			piSessionId: ident.pi_session_id,
			...(inContainer ? {} : { expectedChildPid: process.pid }),
		};
		try {
			syncSharedWsHubClient();
			if (wsHubClient?.isConnected()) {
				const res = await wsHubClient.rpc<{ ok?: boolean; updated?: boolean }>(
					"coms",
					"supervision.set_session",
					payload,
					{ timeoutMs: 2_000 },
				);
				if (res?.updated === true) {
					log.debug("rpc_shutdown_session_persisted", { name: ident.name, project: ident.project, via: "ws" });
				} else {
					log.warn("rpc_shutdown_session_not_persisted", { name: ident.name, project: ident.project, via: "ws" });
				}
				return;
			}
			const updated = await setWsHubSupervisionSession(payload, {
				wsHubUrl: options.wsHubUrl,
				wsHubToken: options.wsHubToken,
				timeoutMs: 1_500,
			});
			if (updated) {
				log.debug("rpc_shutdown_session_persisted", { name: ident.name, project: ident.project, via: "http" });
			} else {
				log.warn("rpc_shutdown_session_not_persisted", { name: ident.name, project: ident.project, via: "http" });
			}
		} catch (err) {
			log.warn("rpc_shutdown_session_persist_failed", {
				name: ident.name,
				project: ident.project,
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}

	/** Flush a shutdown ack line before `cleanShutdown()` runs. */
	function flushShutdownAck(socket: RpcSocketLike, payload: Record<string, unknown>): Promise<void> {
		const p = new Promise<void>((resolve) => {
			let done = false;
			const finish = () => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				socket.unref?.();
				resolve();
			};
			const timer = setTimeout(finish, 150);
			timer.unref?.();
			try {
				socket.end(`${JSON.stringify(payload)}\n`, finish);
			} catch {
				finish();
			}
		});
		pendingShutdownAcks.add(p);
		void p.finally(() => pendingShutdownAcks.delete(p));
		return p;
	}

	async function runGracefulRpcShutdown(
		shutdownCtx: { mode: "rpc"; shutdown: () => void; isIdle?: () => boolean },
		reason: string,
		beforeCleanup?: () => Promise<void>,
	): Promise<boolean> {
		const busy = isAgentBusy();
		const identSnapshot = identity;
		log.info("rpc_shutdown_requested", {
			name: identSnapshot?.name ?? null,
			project: identSnapshot?.project ?? null,
			reason,
			busy,
		});
		if (beforeCleanup) {
			try { await beforeCleanup(); } catch { /* best-effort */ }
		}
		await new Promise<void>((resolve) => {
			const t = setTimeout(resolve, 25);
			t.unref?.();
		});
		if (pendingShutdownAcks.size > 0) {
			await Promise.allSettled([...pendingShutdownAcks]);
		}
		await persistOwnSessionForRevive(identSnapshot);
		try {
			await cleanShutdown({ reason });
		} catch (err) {
			log.warn("rpc_shutdown_cleanup_failed", {
				reason,
				error: err instanceof Error ? err.message : String(err),
			});
		} finally {
			try {
				shutdownCtx.shutdown();
				log.info("rpc_shutdown_invoked", { reason, busy });
			} catch (err) {
				log.warn("rpc_shutdown_ctx_failed", {
					reason,
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}
		return true;
	}

	function handleShutdown(socket: RpcSocketLike, env: ShutdownEnvelope): void {
		const shutdownCtx = currentCtx;
		if (!isSupervisedRpcShutdownCtx(shutdownCtx)) {
			log.warn("shutdown_envelope_rejected", {
				msgId: env.msg_id,
				supervised: process.env.PI_COMS_SUPERVISED_PEER === "1",
				mode: shutdownCtx?.mode ?? null,
			});
			nack(socket, env.msg_id, "shutdown only supported on supervised rpc peers");
			return;
		}
		if (!isAuthorizedShutdownToken(env.shutdown_token, process.env.PI_COMS_SHUTDOWN_TOKEN)) {
			log.warn("shutdown_envelope_unauthorized", { msgId: env.msg_id });
			nack(socket, env.msg_id, "unauthorized shutdown");
			return;
		}
		const busy = isAgentBusy();
		if (rpcShutdownPromise !== null || shuttingDown) {
			log.debug("shutdown_envelope_duplicate", { msgId: env.msg_id, busy });
			void flushShutdownAck(socket, { type: "ack", msg_id: env.msg_id, busy, already_shutting_down: true });
			return;
		}
		const reason = typeof env.reason === "string" && env.reason.trim() ? env.reason.trim() : "rpc_shutdown";
		// Claim synchronously before awaiting socket flush so concurrent requests deduplicate cleanly.
		rpcShutdownPromise = runGracefulRpcShutdown(shutdownCtx, reason, () =>
			flushShutdownAck(socket, { type: "ack", msg_id: env.msg_id, busy }),
		);
	}
	async function cleanShutdown(stopOptions?: ComsPeerStopOptions): Promise<void> {
		syncContainerBusyMarker(false);
		const isReloadShutdown = stopOptions?.reason === "reload";
		if (shuttingDown) {
			if (!isReloadShutdown) {
				nonReloadStopReason = stopOptions?.reason ?? "stop";
				if (shutdownPromise) {
					await shutdownPromise;
				}
				const discardProject = stopOptions?.project ?? lastReloadHandoff?.project;
				const discardSessionId = stopOptions?.sessionId ?? lastReloadHandoff?.sessionId;
				lastReloadHandoff = null;
				if (discardProject && discardSessionId) {
					await discardReloadQueue(
						registry,
						discardProject,
						discardSessionId,
						nonReloadStopReason ?? "stop",
						wsHubClient?.isConnected()
							? (ib) => sendEnvelope(ib.sender_endpoint, {
								type: "response",
								msg_id: ib.msg_id,
								sender_session: discardSessionId,
								sender_endpoint: `${WS_HUB_ENDPOINT_PREFIX}${discardSessionId}`,
								hops: 0,
								timestamp: nowIso(),
								response: null,
								error: "session_closed",
								queued_msg_ids: [],
							})
							: undefined,
					);
				}
			}
			return;
		}
		shuttingDown = true;
		nonReloadStopReason = isReloadShutdown ? null : (stopOptions?.reason ?? "stop");
		const runShutdown = async (): Promise<void> => {
		sessionGeneration++;
		if (reloadDrainTimer) { try { clearTimeout(reloadDrainTimer); } catch { /* ignore */ } reloadDrainTimer = null; }
		pendingSettledAction = null;
		lastTurnStopReason = null;
		try { pi.events.emit("pidash:coms-identity", { name: null, purpose: null }); } catch {}
		const ident = identity; // snapshot before nulling
		const shutdownCtx = currentCtx;
		currentCtx = null;
		identity = null; // null identity so old handlers from previous reload cycles exit via !identity check
		if (keepaliveTimer) { try { clearInterval(keepaliveTimer); } catch { /* ignore */ } keepaliveTimer = null; }
		if (taskHeartbeatTimer) { try { clearInterval(taskHeartbeatTimer); } catch { /* ignore */ } taskHeartbeatTimer = null; }
		if (progressSignalTimer) { try { clearInterval(progressSignalTimer); } catch { /* ignore */ } progressSignalTimer = null; }
		if (pendingReplyCleanupTimers.size > 0) {
			log.debug("pending_reply_cleanup_timers_cleared", { count: pendingReplyCleanupTimers.size });
		}
		for (const timer of pendingReplyCleanupTimers) {
			try { clearTimeout(timer); } catch { /* ignore */ }
		}
		pendingReplyCleanupTimers.clear();
		for (const unsub of wsHubClientChangedUnsubs.splice(0)) {
			try { unsub(); } catch { /* ignore */ }
		}
		rebindSharedWsHubClient = null;
		wsHubRebindRegisterPromise = null;
		for (const unsub of wsHubRpcUnsubs.splice(0)) {
			try { unsub(); } catch { /* ignore */ }
		}
		if (wsHubWelcomeOff) {
			try { wsHubWelcomeOff(); } catch { /* ignore */ }
			wsHubWelcomeOff = null;
		}
		if (wsHubPeerEventOff) {
			try { wsHubPeerEventOff(); } catch { /* ignore */ }
			wsHubPeerEventOff = null;
		}
		if (ident) {
			log.info("shutdown", ident.coms_session_id, "reason", stopOptions?.reason ?? "stop");
		}
		for (const pending of pendingReplies.values()) {
			if (pending.timer) clearTimeout(pending.timer);
			if (pending.resolve) pending.resolve({ error: "session_closed" });
		}
		pendingReplies.clear();
		pendingOutbound.clear();
		queueRecoveryPreviews.clear();
		pendingSpawnedPeers.clear();
		// Snapshot waiting inbound senders and reset all in-memory inbound queue state so
		// /coms stop -> /coms start (which reuses this closure) starts completely clean (#1226).
		// On `/reload` (#1430), persist unfulfilled queued/undelivered inbounds for the same
		// sessionId instead of replying `session_closed`, so the reloaded runtime drains them.
		const wasCurrentDelivered = inboundDelivered;
		const snapshotCurrent = currentInbound;
		const snapshotBundled = [...bundledInbounds];
		const waitingInbounds: InboundContext[] = [];
		const persistedInbounds: PersistedReloadInbound[] = [];
		const persistedIds = new Set<string>();
		const injectedBeforeReload = new Set<string>();
		if (snapshotCurrent && !wasCurrentDelivered) {
			injectedBeforeReload.add(snapshotCurrent.msg_id);
			for (const b of snapshotBundled) injectedBeforeReload.add(b.msg_id);
		}
		const toPersistedReloadInbound = (ib: InboundContext): PersistedReloadInbound => ({
			msg_id: ib.msg_id,
			hops: ib.hops,
			sender_endpoint: ib.sender_endpoint,
			sender_session: ib.sender_session,
			sender_name: ib.sender_name,
			sender_cwd: ib.sender_cwd,
			prompt: ib.prompt,
			tasks: ib.tasks ?? null,
			conversation_id: ib.conversation_id ?? null,
			response_schema: ib.response_schema ?? null,
			queued_at: ib.queued_at,
			...(ib.priority ? { priority: true } : {}),
			...(ib.origin ? { origin: ib.origin } : {}),
			...(ib.injectAttempt ? { injectAttempt: ib.injectAttempt } : {}),
			...(injectedBeforeReload.has(ib.msg_id) ? { wasInjected: true } : {}),
		});

		const effectiveReloadShutdown = isReloadShutdown && nonReloadStopReason === null;
		if (effectiveReloadShutdown && ident) {
			const deliveredBundleIds = new Set<string>();
			const persistCandidate = (ib: InboundContext | null | undefined) => {
				if (!ib || ib.fulfilled || finalizingMsgIds.has(ib.msg_id) || persistedIds.has(ib.msg_id)) return;
				ib.fulfilled = true;
				persistedIds.add(ib.msg_id);
				persistedInbounds.push(toPersistedReloadInbound(ib));
			};
			if (snapshotCurrent && !wasCurrentDelivered) {
				persistCandidate(snapshotCurrent);
				for (const b of snapshotBundled) persistCandidate(b);
			} else if (snapshotCurrent && wasCurrentDelivered) {
				for (const deliveredIb of [snapshotCurrent, ...snapshotBundled]) {
					deliveredBundleIds.add(deliveredIb.msg_id);
					if (!deliveredIb.fulfilled && !finalizingMsgIds.has(deliveredIb.msg_id)) {
						deliveredIb.fulfilled = true;
						waitingInbounds.push(deliveredIb);
					}
				}
			}
			for (const ib of inboundQueue.values()) {
				if (deliveredBundleIds.has(ib.msg_id)) continue;
				persistCandidate(ib);
			}
			if (persistedInbounds.length > 0) {
				try {
					persistReloadQueue(
						registry,
						ident.project,
						ident.coms_session_id,
						ident.endpoint,
						persistedInbounds,
						reloadQueueTtlMs,
						registerSignalHandlers,
					);
					lastReloadHandoff = { project: ident.project, sessionId: ident.coms_session_id };
					// Release this runtime's signal handlers synchronously after the reload guard
					// is registered so handleSigterm/handleSigint never coexist with the guard
					// while shutdown awaits I/O (while preserving them if persistence throws).
					if (signalsBound) {
						process.off("SIGINT", handleSigint);
						process.off("SIGTERM", handleSigterm);
						signalsBound = false;
					}
				} catch (err: any) {
					log.error("reload_queue_persist_failed", {
						sessionId: ident.coms_session_id,
						count: persistedInbounds.length,
						error: err?.message ?? String(err),
					});
					// Fail-safe: if persistence failed, notify senders with session_closed so they never hang.
					for (const item of persistedInbounds) {
						waitingInbounds.push({
							msg_id: item.msg_id,
							hops: item.hops,
							sender_endpoint: item.sender_endpoint,
							sender_session: item.sender_session,
							sender_name: item.sender_name,
							sender_cwd: item.sender_cwd,
							prompt: item.prompt,
							queued_at: item.queued_at,
							fulfilled: true,
						});
					}
				}
			}
		} else {
			const seenInboundIds = new Set<string>();
			for (const ib of inboundQueue.values()) {
				if (!ib.fulfilled && !finalizingMsgIds.has(ib.msg_id)) {
					ib.fulfilled = true;
					waitingInbounds.push(ib);
					seenInboundIds.add(ib.msg_id);
				}
			}
			if (snapshotCurrent && !snapshotCurrent.fulfilled && !finalizingMsgIds.has(snapshotCurrent.msg_id) && !seenInboundIds.has(snapshotCurrent.msg_id)) {
				snapshotCurrent.fulfilled = true;
				waitingInbounds.push(snapshotCurrent);
			}
			const discardProject = stopOptions?.project ?? ident?.project ?? lastReloadHandoff?.project;
			const discardSessionId = stopOptions?.sessionId ?? ident?.coms_session_id ?? lastReloadHandoff?.sessionId ?? options.sessionId;
			lastReloadHandoff = null;
			if (discardProject && discardSessionId) {
				await discardReloadQueue(
					registry,
					discardProject,
					discardSessionId,
					stopOptions?.reason ?? "stop",
					wsHubClient?.isConnected()
						? (ib) => sendEnvelope(ib.sender_endpoint, {
							type: "response",
							msg_id: ib.msg_id,
							sender_session: discardSessionId,
							sender_endpoint: `${WS_HUB_ENDPOINT_PREFIX}${discardSessionId}`,
							hops: 0,
							timestamp: nowIso(),
							response: null,
							error: "session_closed",
							queued_msg_ids: [],
						})
						: undefined,
				);
			}
		}

		// Record closed undelivered inbounds (and pending steers on delivered inbounds) BEFORE
		// sending session_closed so Pi cannot execute any retained followUp copy after stop/restart.
		for (const ib of waitingInbounds) {
			if (ib === snapshotCurrent && wasCurrentDelivered) {
				if ((ib.pendingSteers ?? 0) > 0) {
					rememberClosedId(closedSteerTargetIds, ib.msg_id);
				}
			} else {
				rememberClosedId(closedInboundMsgIds, ib.msg_id);
			}
		}
		inboundQueue.clear();
		comsSendCalledThisTurn.clear();
		bundledInbounds = [];
		currentInbound = null;
		inboundDelivered = false;
		finalizingInbound = false;
		processingInbound = false;
		pendingDrainAfterKill = false;
		emitComsQueue(true);
		if (agentRunning || beforeAgentStartPending) {
			log.debug("agent_busy_transition", { busy: false, agentRunning: false, beforeAgentStartPending: false, processingInbound: false, reason: "shutdown" });
		}
		agentRunning = false;
		beforeAgentStartPending = false;
		lastReportedBusy = false;
		agentRunningUserTurn = false;
		inboundSetDuringUserTurn = false;
		userMessageDuringInbound = false;
		if (ident && waitingInbounds.length > 0) {
			log.info("shutdown_notify_waiting_inbounds", { count: waitingInbounds.length });
			let notifyTimeout: NodeJS.Timeout | undefined;
			await Promise.race([
				Promise.allSettled(waitingInbounds.map((ib) =>
					sendEnvelope(ib.sender_endpoint, {
						type: "response",
						msg_id: ib.msg_id,
						sender_session: ident.coms_session_id,
						sender_endpoint: ident.endpoint,
						hops: 0,
						timestamp: nowIso(),
						response: null,
						error: "session_closed",
						queued_msg_ids: [],
					}).catch((err) => {
						log.debug("shutdown_notify_inbound_failed", ib.msg_id, err instanceof Error ? err.message : String(err));
					}),
				)),
				new Promise<void>((resolve) => {
					notifyTimeout = setTimeout(resolve, 500);
					notifyTimeout.unref?.();
				}),
			]);
			if (notifyTimeout) clearTimeout(notifyTimeout);
		}
		if (wsHubClient) {
			const activeHubClient = wsHubClient;
			const wasOwned = wsHubClientOwned;
			wsHubClient = null;
			wsHubClientOwned = false;
			wsHubActive = false;
			try {
				if (activeHubClient.isConnected()) {
					await activeHubClient.rpc(
						"coms",
						"unregister",
						{ reason: stopOptions?.reason ?? "stop" },
						{ timeoutMs: 1_000 },
					);
				}
			} catch { /* best-effort */ }
			if (wasOwned) {
				try { activeHubClient.close(); } catch { /* ignore */ }
			}
		}
		if (signalsBound) {
			process.off("SIGINT", handleSigint);
			process.off("SIGTERM", handleSigterm);
			signalsBound = false;
		}
		log.debug("recovery_previews_cleared", { reason: "shutdown" });
		clearAllPeerIdleWakes("shutdown");
		peerPiSessionIds.clear();
		peerTaskSnapshots.clear();
		peerTaskEventSeq.clear();
		delegatedPendingTasks.clear();
		peerTaskRefreshInFlight.clear();
		explicitlyKilledSessions.clear();
		explicitlyKilledNames.clear();
		unregisterHasBusyComsPeers?.();
		unregisterHasBusyComsPeers = null;
		busyPeersBridgeSessionKey = DEFAULT_BRIDGE_SESSION_KEY;
		clearPoolVisibilityListeners();
		unsubMalformedRecoveryAborted?.();
		unsubMalformedRecoveryAborted = null;
		recoverySessionKey = DEFAULT_BRIDGE_SESSION_KEY;
		deferredRecoveryInboundId = null;
		deferredRecoveryCtx = null;
		deferredRecoveryMessage = undefined;
		deferredRecoveryMessages = undefined;
		clearDeferredAsyncWatch();
		if (shutdownCtx && isLiveExtensionCtx(shutdownCtx) && shutdownCtx.hasUI) {
			try { shutdownCtx.ui.setWidget("coms-pool", undefined); } catch { /* ignore */ }
			try { shutdownCtx.ui.setStatus("coms", undefined); } catch { /* ignore */ }
		}
		};
		const activePromise = runShutdown().finally(() => {
			if (shutdownPromise === activePromise) shutdownPromise = null;
		});
		shutdownPromise = activePromise;
		await activePromise;
	}

	const handleSigint = () => { log.info("signal_received", { signal: "SIGINT" }); void cleanShutdown({ reason: "signal" }); };
	const handleSigterm = () => { log.info("signal_received", { signal: "SIGTERM" }); void cleanShutdown({ reason: "signal" }); };
	if (!deferred) {
		pi.on("session_shutdown", async (event?: any) => {
			await cleanShutdown({ reason: event?.reason });
		});
	}

	return {
		start: startPeer,
		stop: cleanShutdown,
		getSelf,
		isActive: () => identity !== null,
		sendAsUser,
		openQueueOverlay,
		listLocalInboundQueue,
		killLocalInboundQueueItem,
		getPeerCards: () => [...peerCards.values()],
		markPendingSpawnedPeer,
		clearPendingSpawnedPeer,
		markPeerKilled,
		pruneDeadPeerCards,
		getWsHubClient: () => syncSharedWsHubClient(),
		gatedToolNames,
	};
}

export default function (pi: ExtensionAPI): ComsPeerRuntime | undefined {
	assertMinPiVersionOnLoad("coms-p2p");
	if (process.env.PI_SUBAGENT_CHILD === "1") return undefined;
	return createComsPeerRuntime(pi, { deferred: false });
}
