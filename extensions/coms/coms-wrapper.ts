/**
 * coms-wrapper.ts — On-demand P2P agent communication controller.
 *
 * Drives the instantiable `ComsPeerRuntime` (`coms-p2p.ts`) and unified `ComsRegistry`
 * (`coms-registry.ts`) directly via typed interfaces — supporting `/coms` lifecycle,
 * reload reactivation, peer inventory/supervision tools, and pidash command registration
 * with zero ExtensionAPI proxying or `globalThis.__coms*` side channels.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as http from "node:http";
import * as https from "node:https";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { isLoopbackBindAddress } from "../shared/lan-host.js";
import { buildPidashComsPeersPayload, hubHint, parseFlags, persistState, syncComsActiveTools } from "./coms-shared.js";
import {
    createComsPeerRuntime,
    type ComsActivationOrigin,
    type ComsPeerFlagOverrides,
    type ComsPeerRuntime,
} from "./coms-p2p.js";
import {
    ComsRegistry,
    acquireWsHubAutostartLease,
    cancelWsHubSpawnWaiter,
    fetchWsHubComsSnapshot,
    fetchWsHubSupervisionRecords,
    isRegistryRowAlive,
    isValidProjectNamespace,
    markWsHubSupervisionStopped,
    registerWsHubSpawnWaiter,
    releaseWsHubAutostartLease,
    releaseWsHubSpawnSlot,
    renewWsHubAutostartLease,
    reserveWsHubSpawnSlot,
    resolveComsDir,
    setWsHubSupervisionSession,
    wsHubPeersToRegistryRows,
    type RegistryEntry,
    type WsHubAutostartLeaseResult,
} from "./coms-registry.js";
import { isPeerBusy, type SpawnSlotReservation, type SpawnSlotWaiter, type SupervisionRecord } from "./coms-registry-core.js";
import {
    DEFAULT_BRIDGE_SESSION_KEY,
    hasPublishedWsHubClientProvider,
    onWsHubClientChanged,
    publishedWsHubClient,
    resolveBridgeSessionKey,
    setComsActive,
    waitForPublishedWsHubClient,
} from "../shared/session-bridge.js";
import { resolveWsHubConnection, type WsHubClient } from "../shared/ws-hub-client.js";
import { resolvePiAgentDir, withPropagatedPiAgentDirEnv } from "../shared/pi-agent-dir.js";
import { createLogger } from "../shared/logger.js";
import { isPiOneshotInvocation } from "../shared/oneshot.js";
import { READ_ONLY_LOCAL_ANNOTATIONS, TOOL_NAMESPACES } from "../shared/tool-namespaces.js";
import { emitIfLive, hasInteractiveTui, isBrowserDispatch, isHeadlessChildSession, isLiveExtensionCtx } from "../shared/live-ctx.js";
import {
    WIDGET_MODE_CHANGED_EVENT,
    cycleWidgetMode,
    registerWidgetShortcut,
    setWidgetShortcutActive,
} from "../shared/widget-visibility.js";
import { Type } from "typebox";
import { existsSync, promises as fsPromises } from "node:fs";
import { randomUUID } from "node:crypto";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { resolvePackageRoot } from "../shared/package-root.js";
import { REMOTE_MACHINES_DISABLED_HINT, clearSettingsCache, ensurePiWsHubToken, getCachedSettingsLayers, getRemoteHubConfig, getSetting, isRemoteMachinesEnabled, resolveEffectiveOutsideCwdAccess } from "../orchestrator/project-settings.js";
import { authorizeInteractiveTuiSettingsMutation, buildSettingsRpcSessionBinding, mintSettingsRpcAuth, mutateSetting, type SettingsMutationProof } from "../orchestrator/settings-authority.js";
import type { OpenRemoteMachinesEventPayload } from "../orchestrator/settings-tui.js";
import { MIN_PI_VERSION } from "../shared/pi-version.js";
import {
    buildRemoteMachineImageStatusView,
    clearDismissedRexHosts,
    computePeerPoolCapacity,
    findRemoteMachineForTeardown,
    hasEligiblePoolCapacity,
    isDismissedRexHost,
    mergeRemoteMachineUpdate,
    mintRemoteMachineToken,
    normalizePeerPlacementPreference,
    normalizeRemoteMachineEntry,
    normalizeRemoteMachinesList,
    normalizeRexImportMaxPeersOptions,
    readDismissedRexHosts,
    readRemoteMachineImageStatuses,
    redactRemoteMachine,
    resolveHubProbeUrlForRemote,
    resolveRexImportMaxPeers,
    updateRemoteMachineImageStatus,
    validateRemoteMachineAlias,
    type PeerPoolCapacityBreakdown,
    type ProvisionRemoteHubConfigResult,
    type RedactedRemoteMachineRecord,
    type RemoteMachineProbeResult,
    type RemoteMachineRecord,
    type RemoteMachineTeardownTarget,
    type SyncRemotePodmanImageResult,
    type SyncRemoteRexResult,
} from "../shared/remote-machines.js";
import {
    DEFAULT_REX_SYNC_RPC_TIMEOUT_MS,
    annotateDiscoveredRexHosts,
    discoverRemoteRexHosts,
    findMatchingRexRemoteHost,
    isRexBlockNotFoundError,
    probeRemoteMachineViaRex,
    provisionRemoteHubConfigViaRex,
    summarizeRexPeerError,
    syncRemotePodmanImageViaRex,
    syncRemoteRexViaRex,
} from "../shared/rex-remote.js";
import { tolerantArgs } from "../shared/tool-args.js";
import {
    buildPeerContainerName,
    isValidPeerContainerName,
    readBuildStatus,
    resolveImageForSpawnAsync,
    resolveTargetPeerImageAsync,
    startBackgroundPeerImageBuildAsync,
    tryResolveTargetPeerImageSync,
} from "./podman-peer-helpers.js";
import {
    PEER_SLOT_WAITLIST_ERROR_SUFFIX,
    activationVerified,
    buildPeerSpawn,
    collectComsActivityEvents,
    createPeerSlotWaitlist,
    filterRegistry,
    formatPeerTable,
    inspectRemotePeerViaRex,
    isSupervisorProcess,
    isValidPeerModelToken,
    killRemoteSupervisedPeer,
    listActiveSupervisedPeers,
    listStoppedSupervisedPeers,
    parsePeerSandboxResources,
    parseSupervisorCommandArgs,
    pickSupervisionRecord,
    planActiveClaim,
    planPeerKills,
    resolveKillScope,
    resolvePeerScope,
    resolveRemoteAttachCommand,
    spawnRemoteSupervisedPeer,
    supervisedPeerKeys,
    supervisionRecordMatchesRow,
    type DiscoveredOrphanPeer,
    type KillPlanEntry,
    type RegistryRow,
} from "./coms-peers.js";
import { openComsPeersOverlay, type RevivePeerOutcome } from "./coms-peers-ui.js";
import {
    createComsMachinesComponent,
    formatComsMachinesPlainText,
    openComsMachinesOverlay,
    type AddRemoteMachineInput,
    type ComsMachinesOverlayDeps,
    type MachineRexPeerInspectView,
    type RemoteMachineView,
    type UpdateMachineSyncResult,
    type UpdateRemoteMachineInput,
} from "./coms-machines-ui.js";
import { createTailHistoryReader } from "./coms-history.js";
import { requestDescribe } from "./coms-describe.js";

const execFileAsync = promisify(execFile);
const log = createLogger("coms");

const AUTO_START_SESSION_REASONS = new Set(["startup", "new", "resume", "fork"]);
const MAX_AUTO_START_BASE_LEN = 56;
const MAX_PEER_NAME_LEN = 64;
const MAX_AUTO_START_NAME_ATTEMPTS = 256;
const MAX_AUTO_START_COLLISION_RETRIES = 10;
const AUTO_START_LOCK_POLL_MS = 25;
const AUTO_START_LOCK_TIMEOUT_MS = 3_000;

const MAX_INSPECTED_REX_PEERS = 6;
const MAX_INSPECTED_REX_ATTEMPTS = MAX_INSPECTED_REX_PEERS * 2;

export interface InspectRexPeerSupervisionRecord {
    cname?: string;
    project?: string;
    remote?: boolean;
    machine?: string | null;
    rexBlockId?: string | null;
    stoppedAt?: string | null;
    exitedAt?: string | null;
    failedAt?: string | null;
}

export interface InspectRexPeersForMachineDeps {
    alias: string;
    records?: ReadonlyArray<InspectRexPeerSupervisionRecord>;
    /** Authoritative async hub supervision fetcher (preferred over `records` when supplied). */
    fetchRecords?: () => Promise<ReadonlyArray<InspectRexPeerSupervisionRecord> | null>;
    /** Currently-connected live COMS peer keys (`${project}::${name}`) on this machine, prioritized first. */
    livePeerKeys?: ReadonlySet<string>;
    /** Best-effort hub reconciliation callback when a non-live peer's Rex block is gone (`block target ... not found`). */
    markStopped?: (params: { name: string; project: string; expectedRexBlockId: string }) => Promise<boolean> | boolean;
    hubRpc?: <T>(
        domain: "machines",
        action: string,
        params: Record<string, unknown>,
        opts?: { timeoutMs?: number },
    ) => Promise<T>;
    findMachine: (alias: string) => RemoteMachineRecord | undefined;
    inspectDirect?: typeof inspectRemotePeerViaRex;
    logger?: {
        debug?: (event: string, data?: Record<string, unknown>) => void;
        warn?: (event: string, data?: Record<string, unknown>) => void;
    };
}

/**
 * Inspect active Rex-supervised peers for a remote machine alias (capped at 6),
 * preferring authoritative `pi-ws-server` supervision records + `machines.peer_logs` RPC,
 * prioritizing live connected peers, reconciling gone Rex blocks, and summarizing CLI errors.
 */
export async function inspectRexPeersForMachine(
    deps: InspectRexPeersForMachineDeps,
): Promise<MachineRexPeerInspectView[]> {
    let sourceRecords: ReadonlyArray<InspectRexPeerSupervisionRecord> = deps.records ?? [];
    if (deps.fetchRecords) {
        try {
            const fetched = await deps.fetchRecords();
            if (Array.isArray(fetched)) sourceRecords = fetched;
        } catch (err: unknown) {
            deps.logger?.warn?.("coms_rex_peer_inspect_fetch_records_failed", {
                alias: deps.alias,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }
    const activeRecords = sourceRecords.filter(
        (r) =>
            r.remote === true &&
            r.machine === deps.alias &&
            typeof r.rexBlockId === "string" &&
            r.rexBlockId.trim().length > 0 &&
            !r.stoppedAt &&
            !r.exitedAt &&
            !r.failedAt,
    );
    const livePeerKeys = deps.livePeerKeys;
    const orderedRecords =
        livePeerKeys && livePeerKeys.size > 0
            ? [...activeRecords].sort((a, b) => {
                  const aProj = typeof a.project === "string" && a.project.trim() ? a.project.trim() : "default";
                  const bProj = typeof b.project === "string" && b.project.trim() ? b.project.trim() : "default";
                  const aLive = livePeerKeys.has(`${aProj}::${String(a.cname ?? "").trim()}`) ? 1 : 0;
                  const bLive = livePeerKeys.has(`${bProj}::${String(b.cname ?? "").trim()}`) ? 1 : 0;
                  return bLive - aLive;
              })
            : activeRecords;

    const inspectDirect = deps.inspectDirect ?? inspectRemotePeerViaRex;
    const results: MachineRexPeerInspectView[] = [];
    let attempts = 0;

    for (const rec of orderedRecords) {
        if (results.length >= MAX_INSPECTED_REX_PEERS || attempts >= MAX_INSPECTED_REX_ATTEMPTS) break;
        const name = typeof rec.cname === "string" ? rec.cname.trim() : "";
        if (!name) continue;
        const project = typeof rec.project === "string" && rec.project.trim() ? rec.project.trim() : "default";
        const blockId = rec.rexBlockId!.trim();
        attempts++;

        let captureOk = false;
        let captureText: string | null = null;
        let captureError: string | null = null;
        let processOk = false;
        let running: boolean | null = null;
        let lastExit: number | null = null;
        let processError: string | null = null;
        let inspectedViaHub = false;

        if (deps.hubRpc) {
            try {
                const res = await deps.hubRpc<{
                    ok?: boolean;
                    capture?: { ok?: boolean; text?: string; error?: string };
                    process?: { ok?: boolean; running?: boolean; lastExit?: number | null; error?: string };
                }>("machines", "peer_logs", { alias: deps.alias, blockId, tailLines: 20 }, { timeoutMs: 12_000 });
                captureOk = Boolean(res?.capture?.ok);
                captureText = captureOk ? String(res?.capture?.text ?? "") : null;
                captureError = !captureOk ? (res?.capture?.error ?? null) : null;
                processOk = Boolean(res?.process?.ok);
                running = processOk ? Boolean(res?.process?.running) : null;
                lastExit = processOk && typeof res?.process?.lastExit === "number" ? res.process.lastExit : null;
                processError = !processOk ? (res?.process?.error ?? null) : null;
                inspectedViaHub = true;
            } catch (err: unknown) {
                deps.logger?.warn?.("coms_rex_peer_inspect_hub_rpc_failed", {
                    alias: deps.alias,
                    blockId,
                    error: err instanceof Error ? err.message : String(err),
                });
            }
        }

        if (!inspectedViaHub) {
            const machineRec = deps.findMachine(deps.alias);
            if (!machineRec) continue;
            const inspected = await inspectDirect(machineRec, blockId, { tailLines: 20 }, { logger: log });
            captureOk = inspected.capture.ok;
            captureText = inspected.capture.ok ? inspected.capture.text : null;
            captureError = !inspected.capture.ok ? inspected.capture.error : null;
            processOk = inspected.process.ok;
            running = inspected.process.ok ? inspected.process.running : null;
            lastExit = inspected.process.ok ? inspected.process.lastExit : null;
            processError = !inspected.process.ok ? inspected.process.error : null;
        }

        const blockGone =
            running !== true &&
            (isRexBlockNotFoundError(captureError) || isRexBlockNotFoundError(processError));
        const hasKnownLiveness = livePeerKeys !== undefined;
        const isLive = hasKnownLiveness && livePeerKeys.has(`${project}::${name}`);

        if (blockGone && hasKnownLiveness && !isLive) {
            if (deps.markStopped) {
                try {
                    const marked = await deps.markStopped({ name, project, expectedRexBlockId: blockId });
                    if (!marked) {
                        deps.logger?.warn?.("coms_rex_peer_gone_block_mark_stopped_failed", {
                            alias: deps.alias,
                            name,
                            project,
                            blockId,
                        });
                    }
                } catch (err: unknown) {
                    deps.logger?.warn?.("coms_rex_peer_gone_block_mark_stopped_error", {
                        alias: deps.alias,
                        name,
                        project,
                        blockId,
                        error: err instanceof Error ? err.message : String(err),
                    });
                }
            }
            deps.logger?.debug?.("coms_rex_peer_gone_block_reconciled", {
                alias: deps.alias,
                name,
                project,
                blockId,
            });
            continue;
        }

        const rawError = !captureOk ? captureError : !processOk ? processError : null;
        const summarizedError = rawError ? (summarizeRexPeerError(rawError) || rawError) : null;
        results.push({
            name,
            project,
            rexBlockId: blockId,
            running,
            lastExit,
            scrollbackTail: captureText,
            error: summarizedError,
        });
    }
    return results;
}

export interface RunRemotePeerKillDeps {
    entry: KillPlanEntry;
    machineRec: RemoteMachineTeardownTarget | undefined;
    liveRow?: Pick<RegistryRow, "comsSessionId"> | null;
    activeHub?: {
        isConnected: () => boolean;
        rpc: (
            domain: "coms",
            action: "shutdown" | "supervision.mark_stopped" | string,
            params: Record<string, unknown>,
            opts?: { targetSessionId?: string; timeoutMs?: number },
        ) => Promise<unknown>;
    } | null;
    localHubHttpBaseUrl: string | null;
    wsHubToken?: string | null;
    onSupervisionStopped?: (params: { name: string; project: string; stoppedAt: string }) => void;
    killRemote?: typeof killRemoteSupervisedPeer;
    logger?: {
        debug?: (event: string, data?: Record<string, unknown>) => void;
        warn?: (event: string, data?: Record<string, unknown>) => void;
    };
}

/**
 * Return an updated supervision-record list with `stoppedAt` set on the matching active
 * `(project, cname)` entry (optionally guarded by `expectedRexBlockId` so a revived peer
 * using a newer Rex block is never retired). Returns the original array reference when unchanged.
 */
export function markSupervisionRecordStoppedInList<
    T extends {
        cname?: string;
        project?: string;
        rexBlockId?: string | null;
        stoppedAt?: string | null;
    },
>(
    records: readonly T[],
    params: { name: string; project: string; stoppedAt: string; expectedRexBlockId?: string },
): T[] {
    const targetProj = params.project || "default";
    const expectedBlock = params.expectedRexBlockId?.trim() || undefined;
    let changed = false;
    const next = records.map((rec) => {
        if (rec?.cname !== params.name || (rec.project ?? "default") !== targetProj || rec.stoppedAt) {
            return rec;
        }
        if (expectedBlock && (typeof rec.rexBlockId !== "string" || rec.rexBlockId.trim() !== expectedBlock)) {
            return rec;
        }
        changed = true;
        return { ...rec, stoppedAt: params.stoppedAt };
    });
    return changed ? next : (records as T[]);
}

/**
 * Stop a remote supervised peer: attempt a best-effort graceful WS shutdown RPC
 * when connected, then always fall through to Rex kill + token revocation +
 * authenticated hub `supervision.mark_stopped` reconciliation.
 */
export async function runRemotePeerKill(deps: RunRemotePeerKillDeps): Promise<void> {
    const { entry, machineRec, liveRow, activeHub, localHubHttpBaseUrl, wsHubToken } = deps;
    if (activeHub?.isConnected() && liveRow?.comsSessionId) {
        try {
            await activeHub.rpc(
                "coms",
                "shutdown",
                {
                    name: entry.name,
                    project: entry.project,
                    reason: "coms_peer_kill",
                },
                { targetSessionId: liveRow.comsSessionId, timeoutMs: 2_000 },
            );
        } catch (err) {
            deps.logger?.debug?.("coms_peer_kill_remote_ws_shutdown_failed", {
                name: entry.name,
                project: entry.project,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }

    const markStoppedFn = async (params: { name: string; project: string; stoppedAt?: string }): Promise<boolean> => {
        const stoppedAt = params.stoppedAt ?? new Date().toISOString();
        let marked = false;
        if (activeHub?.isConnected()) {
            try {
                const res = (await activeHub.rpc(
                    "coms",
                    "supervision.mark_stopped",
                    { name: params.name, project: params.project, stoppedAt },
                    { timeoutMs: 3_000 },
                )) as { ok?: boolean } | null | undefined;
                marked = res?.ok === true;
            } catch (err) {
                deps.logger?.warn?.("coms_peer_kill_remote_mark_stopped_rpc_failed", {
                    name: params.name,
                    project: params.project,
                    error: err instanceof Error ? err.message : String(err),
                });
            }
        }
        if (!marked && localHubHttpBaseUrl) {
            marked = await markWsHubSupervisionStopped(
                { name: params.name, project: params.project, stoppedAt },
                {
                    wsHubUrl: localHubHttpBaseUrl,
                    ...(wsHubToken ? { wsHubToken } : {}),
                },
            );
        }
        if (marked) {
            deps.onSupervisionStopped?.({ name: params.name, project: params.project, stoppedAt });
        } else if (activeHub?.isConnected() || localHubHttpBaseUrl) {
            deps.logger?.warn?.("coms_peer_kill_remote_mark_stopped_failed", {
                name: params.name,
                project: params.project,
                machine: entry.machine ?? null,
            });
        }
        return marked;
    };

    await (deps.killRemote ?? killRemoteSupervisedPeer)(entry, machineRec, {
        localHubHttpBaseUrl,
        ...(wsHubToken ? { wsHubToken } : {}),
        markStoppedFn,
    });
}

/**
 * Derive a sanitized default COMS peer base name from `cwd` (e.g. `/path/to/example-repo` → `example-repo`).
 * Guarantees `[A-Za-z0-9][A-Za-z0-9._-]*` within 56 chars so `-2`, `-3`, ... suffixes stay <= 64 chars.
 */
export function deriveAutoStartBaseName(cwd: string): string {
    const raw = path.basename(path.resolve(cwd || process.cwd())).trim();
    const cleaned = raw
        .replace(/[^A-Za-z0-9._-]+/g, "-")
        .replace(/^[^A-Za-z0-9]+/, "")
        .slice(0, MAX_AUTO_START_BASE_LEN)
        .replace(/[-.]+$/, "");
    return cleaned || "session";
}

function hasExplicitCliProjectFlag(argv: string[] = process.argv): boolean {
    for (let i = 2; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === "--project" && typeof argv[i + 1] === "string" && argv[i + 1]!.trim()) return true;
        if (typeof arg === "string" && arg.startsWith("--project=") && arg.slice("--project=".length).trim()) return true;
    }
    return false;
}

type AutoStartProjectLockResult =
    | { ok: true; release: () => Promise<void> }
    | { ok: false; reason: "hub_unavailable" | "timeout" | "auth_rejected" };

async function acquireAutoStartProjectLock(
    project: string,
    wsOpts: {
        wsHubUrl?: string;
        wsHubToken?: string;
        getWsHubClient?: () => WsHubClient | null;
    },
    timeoutMs: number = AUTO_START_LOCK_TIMEOUT_MS,
): Promise<AutoStartProjectLockResult> {
    if (!isValidProjectNamespace(project)) return { ok: false, reason: "hub_unavailable" };
    const deadline = Date.now() + Math.max(0, timeoutMs);
    const leaseTtlMs = Math.max(timeoutMs + 2_000, 10_000);
    const httpOpts = { wsHubUrl: wsOpts.wsHubUrl, wsHubToken: wsOpts.wsHubToken };

    const resolveIdentity = (): { sessionId?: string; sessionSecret?: string } => {
        const client = wsOpts.getWsHubClient?.() ?? null;
        const sessionId = client?.getSessionId?.()?.trim() || undefined;
        const sessionSecret = client?.getSessionSecret?.()?.trim() || undefined;
        return sessionId && sessionSecret ? { sessionId, sessionSecret } : {};
    };

    const acquireOnce = async (): Promise<WsHubAutostartLeaseResult | null> => {
        const liveClient = wsOpts.getWsHubClient?.() ?? null;
        if (liveClient?.isConnected()) {
            try {
                const rpcRes = await liveClient.rpc<{
                    ok?: boolean;
                    acquired?: boolean;
                    token?: string;
                    expiresAt?: number;
                }>("coms", "autostart.acquire", { project, ownerPid: process.pid, ttlMs: leaseTtlMs }, { timeoutMs: 2_000 });
                if (rpcRes && rpcRes.ok !== false) {
                    return {
                        acquired: rpcRes.acquired === true,
                        ...(typeof rpcRes.token === "string" ? { token: rpcRes.token } : {}),
                        ...(typeof rpcRes.expiresAt === "number" ? { expiresAt: rpcRes.expiresAt } : {}),
                    };
                }
            } catch (err) {
                log.debug("coms_auto_start_lock_rpc_fallback", {
                    project,
                    error: err instanceof Error ? err.message : String(err),
                });
            }
        }
        return await acquireWsHubAutostartLease(
            { project, ownerPid: process.pid, ttlMs: leaseTtlMs, ...resolveIdentity() },
            httpOpts,
        );
    };

    const renewOnce = async (
        token: string,
        identity: { sessionId?: string; sessionSecret?: string },
    ): Promise<void> => {
        const liveClient = wsOpts.getWsHubClient?.() ?? null;
        if (liveClient?.isConnected()) {
            try {
                await liveClient.rpc("coms", "autostart.renew", { project, token, ttlMs: leaseTtlMs }, { timeoutMs: 2_000 });
                return;
            } catch { /* fall back to HTTP */ }
        }
        await renewWsHubAutostartLease({ project, token, ttlMs: leaseTtlMs, ...identity }, httpOpts);
    };

    const releaseOnce = async (
        token: string,
        identity: { sessionId?: string; sessionSecret?: string },
    ): Promise<void> => {
        const liveClient = wsOpts.getWsHubClient?.() ?? null;
        if (liveClient?.isConnected()) {
            try {
                await liveClient.rpc("coms", "autostart.release", { project, token }, { timeoutMs: 2_000 });
                return;
            } catch { /* fall back to HTTP */ }
        }
        await releaseWsHubAutostartLease({ project, token, ...identity }, httpOpts);
    };

    while (true) {
        const res = await acquireOnce();
        if (res === null) {
            log.warn("coms_auto_start_lock_hub_unavailable", { project });
            return { ok: false, reason: "hub_unavailable" };
        }
        if (res.authRejected) {
            log.error("coms_auto_start_lock_auth_rejected", {
                project,
                status: res.authStatus ?? null,
                error: res.authError ?? null,
            });
            return { ok: false, reason: "auth_rejected" };
        }
        if (res.acquired && res.token) {
            const token = res.token;
            const leaseIdentity = resolveIdentity();
            const renewIntervalMs = Math.max(1_000, Math.floor(leaseTtlMs / 3));
            const renewTimer = setInterval(() => {
                void renewOnce(token, leaseIdentity).catch(() => {});
            }, renewIntervalMs);
            renewTimer.unref?.();
            return {
                ok: true,
                release: async () => {
                    clearInterval(renewTimer);
                    try {
                        await releaseOnce(token, leaseIdentity);
                    } catch { /* best-effort */ }
                },
            };
        }
        if (Date.now() >= deadline) {
            log.warn("coms_auto_start_lock_timeout", { project });
            return { ok: false, reason: "timeout" };
        }
        await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, AUTO_START_LOCK_POLL_MS);
            t.unref?.();
        });
    }
}

/**
 * Pick the cleanest available auto-start peer name for `project`: `baseName`, or
 * `baseName-2`, `baseName-3`, ... only when a DIFFERENT live peer in `pi-ws-server`
 * already holds that name. Returns `null` when every candidate within `maxAttempts`
 * is occupied or already tried.
 */
export async function resolveAutoStartName(
    registry: ComsRegistry,
    project: string,
    baseName: string,
    excludeSessionId?: string,
    alreadyTried?: ReadonlySet<string>,
    maxAttempts: number = MAX_AUTO_START_NAME_ATTEMPTS,
    entriesOverride?: ReadonlyArray<RegistryEntry>,
): Promise<string | null> {
    const rawEntries = entriesOverride ?? (await registry.fetchLiveEntries({ project }));
    const takenNames = new Set<string>();
    for (const entry of rawEntries) {
        if (excludeSessionId && entry.coms_session_id === excludeSessionId) continue;
        if (typeof entry.name === "string" && entry.name) takenNames.add(entry.name);
    }
    const bound = Math.max(1, Math.floor(maxAttempts));
    for (let suffix = 1; suffix <= bound; suffix++) {
        const suffixStr = suffix === 1 ? "" : `-${suffix}`;
        const maxBase = MAX_PEER_NAME_LEN - suffixStr.length;
        if (maxBase < 1) break;
        const trimmedBase = baseName.slice(0, maxBase).replace(/[-.]+$/, "") || "session";
        const candidate = `${trimmedBase}${suffixStr}`;
        if (alreadyTried?.has(candidate)) continue;
        if (!takenNames.has(candidate)) return candidate;
    }
    return null;
}

function mapToFlagOverrides(values: Map<string, any>): ComsPeerFlagOverrides {
    const out: ComsPeerFlagOverrides = {};
    const cname = values.get("cname");
    if (typeof cname === "string" && cname) out.cname = cname;
    const purpose = values.get("purpose");
    if (typeof purpose === "string" && purpose) out.purpose = purpose;
    const project = values.get("project");
    if (typeof project === "string" && project) out.project = project;
    const color = values.get("color");
    if (typeof color === "string" && color) out.color = color;
    if (values.get("explicit") === true) out.explicit = true;
    return out;
}

export interface ExecutePeerKillDeps {
    killPid?: (pid: number, signal: NodeJS.Signals) => void;
    removeContainer?: (containerName: string) => void;
    isSupervisorProcess?: (pid: number) => boolean;
}

/**
 * Verify that `pid` is actually a live `coms-peer-supervisor.mjs` process before signalling it.
 * Delegates to the shared implementation in `coms-registry-core.ts`.
 */
export function defaultIsSupervisorProcess(pid: number): boolean {
    return isSupervisorProcess(pid);
}

export interface PeerModelRegistryLike {
    find?: (provider: string, modelId: string) => { provider?: string; id?: string } | undefined;
    getAvailable?: () => Array<{ provider?: string; id?: string }>;
    getAll?: () => Array<{ provider?: string; id?: string }>;
}

/**
 * Validate and resolve an optional `coms_peer_spawn(model=...)` override against `ctx.modelRegistry`
 * before spawning a peer (#1770). Supports `"provider/model-id"` and bare `"model-id"` (which
 * inherits the caller's active provider when available, else resolves a unique match; unknown or
 * ambiguous models fail fast).
 */
export function resolvePeerModelOverride(
    rawModel: unknown,
    ctx?: {
        model?: { provider?: string; id?: string };
        modelRegistry?: PeerModelRegistryLike;
    },
): { ok: true; provider?: string; model?: string } | { ok: false; message: string } {
    if (rawModel === undefined || rawModel === null) return { ok: true };
    if (typeof rawModel !== "string") {
        return { ok: false, message: "coms peer spawn: model must be a string ('provider/model-id' or 'model-id')." };
    }
    if (/[\x00-\x1f\x7f]/.test(rawModel)) {
        return { ok: false, message: "coms peer spawn: model must not contain control characters." };
    }
    const trimmed = rawModel.trim();
    if (!trimmed) return { ok: true };
    if (!isValidPeerModelToken(trimmed)) {
        return {
            ok: false,
            message: `coms peer spawn: invalid model "${trimmed}" (must not contain whitespace, control characters, or start with '-').`,
        };
    }

    const registry = ctx?.modelRegistry;
    if (!registry) {
        return {
            ok: false,
            message: "coms peer spawn: model registry unavailable — cannot validate model override.",
        };
    }

    let pool: Array<{ provider?: string; id?: string }> = [];
    let hasPoolSource = false;
    try {
        if (typeof registry.getAvailable === "function") {
            hasPoolSource = true;
            pool = registry.getAvailable() ?? [];
        } else if (typeof registry.getAll === "function") {
            hasPoolSource = true;
            pool = registry.getAll() ?? [];
        }
    } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn("coms_peer_spawn_model_registry_error", { model: trimmed, error: msg });
        return { ok: false, message: `coms peer spawn: failed to query model registry (${msg}).` };
    }

    const activeProvider = typeof ctx?.model?.provider === "string" && ctx.model.provider.trim()
        ? ctx.model.provider.trim()
        : undefined;

    const dedupeMatches = (items: Array<{ provider?: string; id?: string }>): Array<{ provider: string; id: string }> => {
        const seen = new Set<string>();
        const out: Array<{ provider: string; id: string }> = [];
        for (const item of items) {
            const p = typeof item?.provider === "string" ? item.provider.trim() : "";
            const id = typeof item?.id === "string" ? item.id.trim() : "";
            if (!p || !id) continue;
            const key = `${p}::${id}`;
            if (seen.has(key)) continue;
            seen.add(key);
            out.push({ provider: p, id });
        }
        return out;
    };

    const resolveBare = (bareId: string): { ok: true; provider: string; model: string } | { ok: false; message: string } => {
        const matches = dedupeMatches(pool.filter((m) => m?.id === bareId));
        if (activeProvider) {
            const sameProvider = matches.find((m) => m.provider === activeProvider);
            if (sameProvider) {
                return { ok: true, provider: sameProvider.provider, model: sameProvider.id };
            }
            if (!hasPoolSource && typeof registry.find === "function") {
                const exact = registry.find(activeProvider, bareId);
                if (exact && typeof exact.provider === "string" && typeof exact.id === "string") {
                    return { ok: true, provider: exact.provider.trim(), model: exact.id.trim() };
                }
            }
        }
        if (matches.length === 1) {
            return { ok: true, provider: matches[0]!.provider, model: matches[0]!.id };
        }
        if (matches.length > 1) {
            const options = matches.map((m) => `${m.provider}/${m.id}`).join(", ");
            return {
                ok: false,
                message: `coms peer spawn: ambiguous model "${trimmed}" matches multiple providers (${options}). Pass an explicit "provider/model-id" (call list_models to see available pairs).`,
            };
        }
        return {
            ok: false,
            message: `coms peer spawn: unknown or unavailable model "${trimmed}". Call list_models to see available provider/model pairs.`,
        };
    };

    const slashIdx = trimmed.indexOf("/");
    if (slashIdx >= 0) {
        if (slashIdx === 0 || slashIdx === trimmed.length - 1) {
            return {
                ok: false,
                message: `coms peer spawn: invalid model "${trimmed}" (expected "provider/model-id" or "model-id").`,
            };
        }
        const reqProvider = trimmed.slice(0, slashIdx);
        const reqModel = trimmed.slice(slashIdx + 1);
        if (!isValidPeerModelToken(reqProvider) || !isValidPeerModelToken(reqModel)) {
            return {
                ok: false,
                message: `coms peer spawn: invalid model "${trimmed}" (provider and model must not contain whitespace, control characters, or start with '-').`,
            };
        }
        if (hasPoolSource) {
            // Check exact qualified "provider/model-id" FIRST so an explicit selection from
            // list_models always targets the named provider rather than being redirected (#1770).
            const exact = pool.find((m) => String(m?.provider ?? "").trim() === reqProvider && String(m?.id ?? "").trim() === reqModel);
            if (exact) {
                return { ok: true, provider: reqProvider, model: reqModel };
            }
            // Fallback for bare model IDs that themselves contain "/" (e.g. "anthropic/claude-sonnet-4.6"
            // on OpenRouter) when no exact (reqProvider, reqModel) match exists.
            if (pool.some((m) => String(m?.id ?? "").trim() === trimmed)) {
                return resolveBare(trimmed);
            }
        } else if (typeof registry.find === "function") {
            const exact = registry.find(reqProvider, reqModel);
            if (exact && typeof exact.provider === "string" && typeof exact.id === "string") {
                return { ok: true, provider: exact.provider.trim(), model: exact.id.trim() };
            }
            if (activeProvider && activeProvider !== reqProvider) {
                const activeBare = registry.find(activeProvider, trimmed);
                if (activeBare && typeof activeBare.provider === "string" && typeof activeBare.id === "string") {
                    return { ok: true, provider: activeBare.provider.trim(), model: activeBare.id.trim() };
                }
            }
        }
        return {
            ok: false,
            message: `coms peer spawn: unknown or unavailable model "${trimmed}". Call list_models to see available provider/model pairs.`,
        };
    }

    return resolveBare(trimmed);
}

/**
 * Enrich live registry rows with metadata from host supervision records.
 * Captures `peerContainer` BEFORE any mutation so a stale Podman supervision record can never
 * attach a container name or dead `hostPid` to a live native peer.
 */
export function attachSupervisionMeta(rows: RegistryRow[], records: any[]): RegistryRow[] {
    for (const row of rows) {
        const record = pickSupervisionRecord(records, row);
        if (!record) continue;
        if (typeof (record as any).createdBy === "string") row.createdBy = (record as any).createdBy;
        const peerContainer = typeof row.container === "string" && row.container.trim() ? row.container.trim() : null;
        const recContainer =
            typeof (record as any).container === "string" && (record as any).container.trim()
                ? (record as any).container.trim()
                : null;
        const isPodmanRecord = (record as any).sandbox === "podman" || Boolean(recContainer);

        // Verify supervision ownership BEFORE mutating row.hostPid so a copied childPid
        // can never self-confirm ownership for requestedProvider/requestedModel on a dead
        // legacy Podman record (#1770).
        const recordMatchesRow = supervisionRecordMatchesRow(record, row);

        // Attach hostPid & resource limits ONLY when the peer itself reported the matching
        // container identity (via PI_COMS_CONTAINER_NAME) — never let a stale Podman record
        // override a native peer.
        if (isPodmanRecord && recContainer && peerContainer === recContainer) {
            if (
                !row.hostPid &&
                Number.isInteger((record as any).childPid) &&
                (record as any).childPid > 0
            ) {
                row.hostPid = (record as any).childPid;
            }
            const resources = parsePeerSandboxResources((record as any).resources);
            if (resources) row.resources = resources;
        }

        if (recordMatchesRow) {
            const recProvider = typeof (record as any).provider === "string" && (record as any).provider.trim()
                ? (record as any).provider.trim()
                : null;
            const recModel = typeof (record as any).model === "string" && (record as any).model.trim()
                ? (record as any).model.trim()
                : null;
            // Keep requested launch settings strictly separate from peer-reported active provider/model
            // so we never synthesize a cross-mixed (requestedProvider, activeModel) pair (#1770).
            if (recProvider) row.requestedProvider = recProvider;
            if (recModel) row.requestedModel = recModel;
        }
    }
    return rows;
}

/**
 * Resolve and validate the local Podman sandbox directory (`~/.pi/sandboxes/<containerName>` or
 * `$PI_COMS_SANDBOX_DIR/<containerName>`) for a single verified `pi-peer-*` container.
 * Returns `null` if `containerName` is invalid or does not resolve as a direct child of the sandbox base.
 */
export function resolveValidatedLocalPeerSandboxDir(
    containerName: string,
    opts: { homeDir?: string; env?: NodeJS.ProcessEnv } = {},
): string | null {
    if (!isValidPeerContainerName(containerName)) return null;
    const env = opts.env ?? process.env;
    const configured = (env.PI_COMS_SANDBOX_DIR || "").trim();
    const sandboxBase = opts.homeDir !== undefined
        ? path.resolve(path.join(opts.homeDir, ".pi", "sandboxes"))
        : configured
            ? path.resolve(configured)
            : path.resolve(path.join(os.homedir(), ".pi", "sandboxes"));
    const sandboxDir = path.resolve(path.join(sandboxBase, containerName));
    if (path.dirname(sandboxDir) !== sandboxBase || path.basename(sandboxDir) !== containerName) {
        return null;
    }
    return sandboxDir;
}

/**
 * Stop one planned peer kill entry.
 * For containerized peers (#1512):
 * 1. Validates container name against `VALID_PEER_CONTAINER_RE` before any Podman invocation.
 * 2. Verifies supervisor process identity (`isSupervisorProcess`) before signalling `SIGTERM`
 *    when `reason === "supervisor"`, letting the supervisor perform graceful `podman stop`
 *    followed by cleanup without blocking the interactive session event loop.
 * 3. Falls back to detached non-blocking `podman rm -f -- <container>` (followed by removing
 *    that peer's validated `~/.pi/sandboxes/<container>` directory with `podman unshare`
 *    fallback) whenever no verified live supervisor was signalled (e.g. crashed supervisor or
 *    reused PID).
 */
export function executePeerKillEntry(
    entry: KillPlanEntry,
    deps: ExecutePeerKillDeps = {},
): boolean {
    const killPid = deps.killPid ?? ((pid: number, sig: NodeJS.Signals) => { process.kill(pid, sig); });
    const detach = (child: ChildProcess) => {
        // Without a listener, a machine without podman would end Pi with an uncaught error.
        child.on("error", () => {});
        child.unref();
        if (child.pid === undefined) throw new Error(`cannot start ${child.spawnfile}`);
    };
    const removeContainer = deps.removeContainer ?? ((containerName: string) => {
        const sandboxDir = resolveValidatedLocalPeerSandboxDir(containerName);
        if (sandboxDir) {
            detach(spawn(
                "/bin/sh",
                [
                    "-c",
                    'if podman rm -f -- "$1" >/dev/null 2>&1 || ! podman container exists "$1" >/dev/null 2>&1; then rm -rf -- "$2" 2>/dev/null || podman unshare rm -rf -- "$2" >/dev/null 2>&1 || true; fi',
                    "_",
                    containerName,
                    sandboxDir,
                ],
                { detached: true, stdio: "ignore" },
            ));
            return;
        }
        detach(spawn("podman", ["rm", "-f", "--", containerName], { detached: true, stdio: "ignore" }));
    });
    const checkSupervisor = deps.isSupervisorProcess ?? defaultIsSupervisorProcess;

    const validContainer = entry.container && isValidPeerContainerName(entry.container) ? entry.container : null;
    if (entry.container && !validContainer) {
        log.warn("coms_peer_container_name_rejected", { name: entry.name, project: entry.project, container: entry.container });
    }

    let supervisorSignalled = false;
    if (entry.signalPid !== null && entry.signalPid > 0) {
        const verifiedSupervisor = entry.reason !== "supervisor" || checkSupervisor(entry.signalPid);
        if (!verifiedSupervisor) {
            log.warn("coms_peer_supervisor_pid_reused", {
                name: entry.name,
                project: entry.project,
                pid: entry.signalPid,
                container: validContainer,
            });
        } else {
            try {
                killPid(entry.signalPid, "SIGTERM");
                supervisorSignalled = entry.reason === "supervisor";
                if (!validContainer) return true;
            } catch (error: unknown) {
                log.warn("coms_peer_kill failed", {
                    name: entry.name,
                    pid: entry.signalPid,
                    container: validContainer,
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        }
    }

    if (validContainer && !supervisorSignalled) {
        try {
            removeContainer(validContainer);
            log.info("coms_peer_container_remove_dispatched", { name: entry.name, project: entry.project, container: validContainer });
            return true;
        } catch (error: unknown) {
            log.error("coms_peer_container_remove_failed", {
                name: entry.name,
                container: validContainer,
                error: error instanceof Error ? error.message : String(error),
            });
        }
    }

    return supervisorSignalled;
}

export interface ScanSupervisorOptions {
    /** Target COMS root directory; supervisors from other COMS roots are excluded (#1921). */
    comsDir?: string;
    /** Default COMS root used when a supervisor process has no `PI_COMS_DIR` env var. */
    defaultComsDir?: string;
    /** Supervision records from `comsDir` (used to verify ownership on non-Linux hosts without `/proc`). */
    records?: readonly any[];
}

export interface ScanSupervisorDeps {
    platform?: NodeJS.Platform;
    selfPid?: number;
    readProcDir?: () => Promise<string[]> | string[];
    readProcCmdline?: (pid: number) => Promise<string> | string;
    readProcEnviron?: (pid: number) => Promise<string> | string;
    runPsForPids?: (pids: readonly number[]) => Promise<string> | string;
}

function extractComsDirFromEnviron(rawEnviron: string, fallbackComsDir: string): string {
    for (const entry of rawEnviron.split("\0")) {
        if (entry.startsWith("PI_COMS_DIR=")) {
            const val = entry.slice("PI_COMS_DIR=".length).trim();
            if (val) return path.resolve(val);
        }
    }
    return path.resolve(fallbackComsDir);
}

/**
 * Scan live `coms-peer-supervisor.mjs` processes on the host asynchronously so `coms_peer_kill`
 * can stop disconnected/orphaned supervised peers that are absent from `pi-ws-server` without
 * blocking the event loop or crossing `comsDir` boundaries (#1921).
 *
 * Returns `[]` under `NODE_TEST_CONTEXT` unless explicit test `deps` are injected.
 */
export async function scanLiveSupervisorProcesses(
    opts: ScanSupervisorOptions = {},
    deps?: ScanSupervisorDeps,
): Promise<DiscoveredOrphanPeer[]> {
    if (!deps && process.env.NODE_TEST_CONTEXT) return [];
    const platform = deps?.platform ?? process.platform;
    const selfPid = deps?.selfPid ?? process.pid;
    const targetComsDir = typeof opts.comsDir === "string" && opts.comsDir.trim()
        ? path.resolve(opts.comsDir.trim())
        : null;
    const defaultComsDir = path.resolve(
        opts.defaultComsDir?.trim() || path.join(os.homedir(), ".pi", "coms"),
    );
    const activeRecordsByPid = new Map<number, { name: string; project: string; container: string | null }>();
    for (const rec of opts.records ?? []) {
        if (rec?.stoppedAt || rec?.exitedAt || rec?.failedAt) continue;
        const pid = typeof rec?.pid === "number" && Number.isInteger(rec.pid) && rec.pid > 0 ? rec.pid : null;
        const name = typeof rec?.cname === "string" ? rec.cname.trim() : "";
        if (!pid || !name) continue;
        const project = typeof rec?.project === "string" && rec.project.trim() ? rec.project.trim() : "default";
        const expectedCtr = buildPeerContainerName(project, name);
        const recCtr = typeof rec?.container === "string" && rec.container.trim() === expectedCtr ? expectedCtr : null;
        activeRecordsByPid.set(pid, { name, project, container: recCtr });
    }

    const out: DiscoveredOrphanPeer[] = [];

    if (platform === "linux" || deps?.readProcDir || deps?.readProcCmdline) {
        let entries: string[];
        try {
            entries = await (deps?.readProcDir ? deps.readProcDir() : fsPromises.readdir("/proc"));
        } catch {
            return [];
        }
        const readCmdline = deps?.readProcCmdline ?? ((pid: number) => fsPromises.readFile(`/proc/${pid}/cmdline`, "utf8"));
        const readEnviron = deps?.readProcEnviron ?? ((pid: number) => fsPromises.readFile(`/proc/${pid}/environ`, "utf8"));
        for (const entry of entries) {
            if (!/^\d+$/.test(entry)) continue;
            const pid = Number.parseInt(entry, 10);
            if (!Number.isInteger(pid) || pid <= 0 || pid === selfPid) continue;
            let raw: string;
            try {
                raw = await readCmdline(pid);
            } catch {
                continue;
            }
            if (!raw || !raw.includes("coms-peer-supervisor.mjs")) continue;
            const argv = raw.split("\0").filter((part) => part.length > 0);
            const parsed = parseSupervisorCommandArgs(argv);
            if (!parsed) continue;

            if (targetComsDir) {
                let matchesComsDir = false;
                try {
                    const rawEnv = await readEnviron(pid);
                    matchesComsDir = extractComsDirFromEnviron(rawEnv, defaultComsDir) === targetComsDir;
                } catch {
                    // If /proc/<pid>/environ is unreadable, accept only if an active supervision record
                    // from this comsDir matches the exact pid + (project, name).
                    const rec = activeRecordsByPid.get(pid);
                    matchesComsDir = Boolean(rec && rec.name === parsed.name && rec.project === parsed.project);
                }
                if (!matchesComsDir) continue;
            }

            out.push({
                name: parsed.name,
                project: parsed.project,
                supervisorPid: pid,
                container: parsed.container,
            });
        }
        return out;
    }

    // Non-Linux hosts without /proc: never split `ps` lines on whitespace to infer flags (spaces
    // in cwd/purpose/project corrupt argument boundaries). Instead verify only active non-retired
    // supervision records belonging to this comsDir against `ps -o pid=,args= -p <pids>`.
    const candidatePids = [...activeRecordsByPid.keys()].filter((pid) => pid !== selfPid);
    if (candidatePids.length === 0) return [];

    let psOutput = "";
    try {
        psOutput = await (deps?.runPsForPids
            ? deps.runPsForPids(candidatePids)
            : execFileAsync("ps", ["-o", "pid=,args=", "-p", candidatePids.join(",")], {
                encoding: "utf8",
                timeout: 2_000,
            }).then((res) => res.stdout));
    } catch {
        return [];
    }

    for (const rawLine of psOutput.split(/\r?\n/)) {
        const match = /^\s*(\d+)\s+(.+)$/.exec(rawLine);
        if (!match) continue;
        const pid = Number.parseInt(match[1]!, 10);
        const rec = activeRecordsByPid.get(pid);
        if (!rec) continue;
        const cmdline = match[2]!.trim();
        const firstToken = cmdline.split(/\s+/, 1)[0] ?? "";
        const baseExe = firstToken.split(/[/\\]/).pop() ?? "";
        if (!/^node(?:js)?(?:\.exe)?$/i.test(baseExe)) continue;
        if (!/(?:^|[\s/\\])coms-peer-supervisor\.mjs(?:\s|$)/.test(cmdline)) continue;
        const escapedName = rec.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        if (!new RegExp(`(?:^|[\\s/\\\\])coms-peer-supervisor\\.mjs\\s+${escapedName}(?:\\s|$)`).test(cmdline)) continue;
        out.push({
            name: rec.name,
            project: rec.project,
            supervisorPid: pid,
            container: rec.container,
        });
    }
    return out;
}

export interface InspectedPeerContainer {
    container: string;
    name?: string;
    project?: string;
    comsDir?: string;
}

export interface ScanRunningContainersDeps {
    listContainers?: () => Promise<string[]> | string[];
    inspectContainers?: (containerNames: readonly string[]) => Promise<InspectedPeerContainer[]> | InspectedPeerContainer[];
}

async function defaultListRunningPeerContainers(): Promise<string[]> {
    try {
        const { stdout } = await execFileAsync("podman", ["ps", "--format", "{{.Names}}"], {
            encoding: "utf8",
            timeout: 3_000,
        });
        return stdout
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter((name) => isValidPeerContainerName(name));
    } catch {
        return [];
    }
}

async function defaultInspectPeerContainers(
    containerNames: readonly string[],
): Promise<InspectedPeerContainer[]> {
    const valid = containerNames.filter((name) => isValidPeerContainerName(name));
    if (valid.length === 0) return [];
    try {
        const { stdout } = await execFileAsync("podman", ["inspect", "--", ...valid], {
            encoding: "utf8",
            timeout: 3_000,
        });
        const parsed = JSON.parse(stdout);
        if (!Array.isArray(parsed)) return [];
        const out: InspectedPeerContainer[] = [];
        for (const item of parsed) {
            if (!item || typeof item !== "object") continue;
            const rawContainer = typeof (item as any).Name === "string"
                ? (item as any).Name.replace(/^\/+/, "").trim()
                : "";
            if (!isValidPeerContainerName(rawContainer)) continue;
            const envList: unknown[] = Array.isArray((item as any)?.Config?.Env) ? (item as any).Config.Env : [];
            let name: string | undefined;
            let project: string | undefined;
            let comsDir: string | undefined;
            for (const kv of envList) {
                if (typeof kv !== "string") continue;
                if (kv.startsWith("PI_PEER_CNAME=")) name = kv.slice("PI_PEER_CNAME=".length).trim() || undefined;
                else if (kv.startsWith("PI_PEER_PROJECT=")) project = kv.slice("PI_PEER_PROJECT=".length).trim() || undefined;
                else if (kv.startsWith("PI_COMS_DIR=")) comsDir = kv.slice("PI_COMS_DIR=".length).trim() || undefined;
            }
            out.push({ container: rawContainer, name, project, comsDir });
        }
        return out;
    } catch {
        return [];
    }
}

/**
 * Discover running `pi-peer-*` Podman containers asynchronously and verify each container's
 * `(project, name)` hash (`buildPeerContainerName`) and owning `PI_COMS_DIR` (#1921).
 *
 * Returns `[]` under `NODE_TEST_CONTEXT` unless explicit test `deps` are injected.
 */
export async function scanRunningPeerContainers(
    opts: {
        comsDir?: string;
        knownPeers?: ReadonlyArray<{ name?: string; project?: string }>;
        request?: { name?: string; project?: string; all?: boolean };
    } = {},
    deps?: ScanRunningContainersDeps,
): Promise<DiscoveredOrphanPeer[]> {
    if (!deps && process.env.NODE_TEST_CONTEXT) return [];
    const running = (await (deps?.listContainers ? deps.listContainers() : defaultListRunningPeerContainers()))
        .map((c) => c.trim())
        .filter((c) => isValidPeerContainerName(c));
    if (running.length === 0) return [];

    const targetComsDir = typeof opts.comsDir === "string" && opts.comsDir.trim()
        ? path.resolve(opts.comsDir.trim())
        : null;

    // When comsDir is specified, inspect all running `pi-peer-*` containers in one batched call
    // so PI_COMS_DIR ownership is verified before any container enters the kill plan.
    if (targetComsDir) {
        const inspected = await (deps?.inspectContainers ? deps.inspectContainers(running) : defaultInspectPeerContainers(running));
        const out: DiscoveredOrphanPeer[] = [];
        for (const item of inspected) {
            const name = typeof item.name === "string" ? item.name.trim() : "";
            const project = typeof item.project === "string" ? item.project.trim() : "";
            const ctrComsDir = typeof item.comsDir === "string" ? item.comsDir.trim() : "";
            if (!name || !project || !ctrComsDir) continue;
            if (!isValidPeerContainerName(item.container)) continue;
            if (buildPeerContainerName(project, name) !== item.container) continue;
            if (path.resolve(ctrComsDir) !== targetComsDir) continue;
            out.push({ name, project, supervisorPid: null, container: item.container });
        }
        return out;
    }

    const byContainer = new Map<string, { name: string; project: string }>();
    for (const peer of opts.knownPeers ?? []) {
        const name = typeof peer?.name === "string" ? peer.name.trim() : "";
        if (!name) continue;
        const project = typeof peer?.project === "string" && peer.project.trim() ? peer.project.trim() : "default";
        byContainer.set(buildPeerContainerName(project, name), { name, project });
    }
    const reqName = typeof opts.request?.name === "string" ? opts.request.name.trim() : "";
    const reqProject = typeof opts.request?.project === "string" ? opts.request.project.trim() : "";
    if (reqName && reqProject && reqProject !== "*") {
        const expected = buildPeerContainerName(reqProject, reqName);
        if (!byContainer.has(expected)) byContainer.set(expected, { name: reqName, project: reqProject });
    }

    const out: DiscoveredOrphanPeer[] = [];
    const unmapped: string[] = [];
    for (const container of running) {
        const known = byContainer.get(container);
        if (known) {
            out.push({ name: known.name, project: known.project, supervisorPid: null, container });
        } else {
            unmapped.push(container);
        }
    }

    if (unmapped.length > 0) {
        const inspected = await (deps?.inspectContainers ? deps.inspectContainers(unmapped) : defaultInspectPeerContainers(unmapped));
        for (const item of inspected) {
            const name = typeof item.name === "string" ? item.name.trim() : "";
            const project = typeof item.project === "string" ? item.project.trim() : "";
            if (!name || !project) continue;
            if (!isValidPeerContainerName(item.container)) continue;
            if (buildPeerContainerName(project, name) !== item.container) continue;
            out.push({ name, project, supervisorPid: null, container: item.container });
        }
    }

    return out;
}

/**
 * Combine live host `coms-peer-supervisor.mjs` processes and running `pi-peer-*` Podman containers
 * belonging to `args.comsDir` into deduplicated `DiscoveredOrphanPeer` records (#1921).
 */
export async function discoverOrphanPeers(
    args: {
        records: readonly any[];
        comsDir?: string;
        request?: { name?: string; project?: string; all?: boolean };
    },
    deps?: {
        scanSupervisors?: () => Promise<DiscoveredOrphanPeer[]> | DiscoveredOrphanPeer[];
        containerDeps?: ScanRunningContainersDeps;
    },
): Promise<DiscoveredOrphanPeer[]> {
    const supervisors = deps?.scanSupervisors
        ? await deps.scanSupervisors()
        : await scanLiveSupervisorProcesses({ comsDir: args.comsDir, records: args.records });
    const knownPeers: Array<{ name?: string; project?: string }> = [];
    for (const rec of args.records) {
        if (typeof rec?.cname === "string" && rec.cname.trim()) {
            knownPeers.push({ name: rec.cname, project: rec.project });
        }
    }
    for (const sup of supervisors) {
        knownPeers.push({ name: sup.name, project: sup.project });
    }
    const containers = await scanRunningPeerContainers(
        { comsDir: args.comsDir, knownPeers, request: args.request },
        deps?.containerDeps,
    );

    const byKey = new Map<string, DiscoveredOrphanPeer>();
    const merge = (item: DiscoveredOrphanPeer) => {
        const key = `${item.project}::${item.name}`;
        const existing = byKey.get(key);
        if (!existing) {
            byKey.set(key, { ...item });
            return;
        }
        if ((existing.supervisorPid == null || existing.supervisorPid <= 0) && item.supervisorPid && item.supervisorPid > 0) {
            existing.supervisorPid = item.supervisorPid;
        }
        if (!existing.container && item.container) {
            existing.container = item.container;
        }
    };
    for (const sup of supervisors) merge(sup);
    for (const ctr of containers) merge(ctr);
    const merged = [...byKey.values()];
    if (merged.length > 0) {
        log.debug("coms_peer_kill_orphans_discovered", { count: merged.length });
    }
    return merged;
}

function wsHubHttpJson(
    baseUrl: string,
    method: "GET" | "DELETE",
    pathname: string,
    token?: string,
    timeoutMs = 800,
): Promise<{ status: number; body: any } | null> {
    let parsed: URL;
    try {
        parsed = new URL(pathname, baseUrl);
    } catch {
        return Promise.resolve(null);
    }
    const transport = parsed.protocol === "https:" ? https : http;
    return new Promise((resolve) => {
        let settled = false;
        const finish = (val: { status: number; body: any } | null) => {
            if (settled) return;
            settled = true;
            resolve(val);
        };
        const req = transport.request(
            {
                hostname: parsed.hostname.replace(/^\[|\]$/g, ""),
                port: parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80,
                path: `${parsed.pathname}${parsed.search}`,
                method,
                timeout: timeoutMs,
                ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
                agent: false,
            },
            (res) => {
                let raw = "";
                res.setEncoding("utf8");
                res.on("data", (chunk: string) => {
                    if (raw.length < 131072) raw += chunk;
                });
                res.on("end", () => {
                    try {
                        finish({ status: res.statusCode ?? 0, body: raw ? JSON.parse(raw) : null });
                    } catch {
                        finish({ status: res.statusCode ?? 0, body: null });
                    }
                });
            },
        );
        req.on("error", () => finish(null));
        req.on("timeout", () => {
            req.destroy();
            finish(null);
        });
        req.end();
    });
}

/**
 * Best-effort revocation of persisted `pi-ws-server` peer bearer tokens belonging to killed peers.
 * `/api/tokens` answers on loopback or to the token of a connected machine: a hub on this machine is asked on
 * `127.0.0.1:<port>` / `[::1]:<port>` also when `wsHubUrl` uses another address (#1921), a remote hub directly.
 */
export async function revokePeerWsTokens(
    entries: readonly Pick<KillPlanEntry, "name" | "project" | "container">[],
    wsHubOpts?: { wsHubUrl?: string; wsHubToken?: string },
): Promise<number> {
    if (entries.length === 0) return 0;
    const target = resolveWsHubConnection({
        wsHubUrl: wsHubOpts?.wsHubUrl,
        wsHubToken: wsHubOpts?.wsHubToken,
    });
    if (!target) return 0;

    const proto = target.httpBaseUrl.startsWith("https://") ? "https" : "http";
    const candidateBaseUrls = isLoopbackBindAddress(target.host) || getRemoteHubConfig()
        ? [target.httpBaseUrl]
        : [`${proto}://127.0.0.1:${target.port}`, `${proto}://[::1]:${target.port}`];

    let activeBaseUrl: string | null = null;
    let listRes: { status: number; body: any } | null = null;
    for (const baseUrl of candidateBaseUrls) {
        const res = await wsHubHttpJson(baseUrl, "GET", "/api/tokens", target.token);
        if (res?.status === 200) {
            activeBaseUrl = baseUrl;
            listRes = res;
            break;
        }
        listRes = res;
    }

    if (!activeBaseUrl || listRes?.status !== 200) {
        log.warn("coms_peer_kill_token_list_failed", {
            status: listRes?.status ?? null,
            candidates: candidateBaseUrls,
        });
        return 0;
    }

    const tokens = Array.isArray(listRes.body?.tokens) ? listRes.body.tokens : [];
    if (tokens.length === 0) return 0;

    const matchContainers = new Set<string>();
    const matchLabels = new Set<string>();
    for (const entry of entries) {
        if (entry.container && isValidPeerContainerName(entry.container)) {
            matchContainers.add(entry.container);
        }
        matchContainers.add(buildPeerContainerName(entry.project, entry.name));
        matchLabels.add(`podman:${entry.name}@${entry.project}`);
    }

    let revoked = 0;
    for (const tok of tokens) {
        if (!tok || typeof tok !== "object") continue;
        if (tok.role !== "peer" || typeof tok.tokenId !== "string" || !tok.tokenId) continue;
        const machineMatch = typeof tok.machine === "string" && matchContainers.has(tok.machine);
        const labelMatch = typeof tok.label === "string" && matchLabels.has(tok.label);
        if (!machineMatch && !labelMatch) continue;
        const delRes = await wsHubHttpJson(
            activeBaseUrl,
            "DELETE",
            `/api/tokens/${encodeURIComponent(tok.tokenId)}`,
            target.token,
        );
        if (delRes?.status === 200) {
            revoked++;
        }
    }

    if (revoked > 0) {
        log.info("coms_peer_kill_tokens_revoked", { revoked, peers: entries.length });
    }
    return revoked;
}

export interface RegisterComsOptions {
    /** Override COMS directory (primarily for isolated tests). */
    comsDir?: string;
    /** Override session ID passed to the peer runtime (primarily for isolated tests). */
    sessionId?: string;
    /** Allow peer runtime registration even when `PI_SUBAGENT_CHILD=1`. */
    allowSubagentChild?: boolean;
    /** Whether to bind process SIGINT/SIGTERM handlers while active (default: true). */
    registerSignalHandlers?: boolean;
    /** Override reload-handoff queue TTL in ms (primarily for isolated tests). */
    reloadQueueTtlMs?: number;
    /** Override pending spawned-peer wake-up TTL in ms (primarily for isolated tests). */
    pendingSpawnTtlMs?: number;
    /** Override debounced stalled-idle peer wake delay in ms (primarily for isolated tests). */
    stalledIdleWakeMs?: number;
    /** Override per-project auto-start lock acquisition timeout in ms (primarily for isolated tests). */
    autoStartLockTimeoutMs?: number;
    /** Override cross-process spawn cap lock acquisition timeout in ms (primarily for isolated tests). */
    spawnCapLockTimeoutMs?: number;
    /** Override peer-slot waitlist fs.watch debounce delay in ms (primarily for isolated tests). */
    slotWaitlistDebounceMs?: number;
    /** Override peer-slot waitlist fallback poll interval in ms (primarily for isolated tests). */
    slotWaitlistPollMs?: number;
    /** Override peer-slot waitlist entry TTL in ms (primarily for isolated tests). */
    slotWaitlistTtlMs?: number;
    /** Override child process spawner (primarily for isolated tests). */
    spawnProcess?: typeof spawn;
    /** Override remote peer spawner (primarily for isolated tests). */
    spawnRemotePeer?: typeof spawnRemoteSupervisedPeer;
    /** Override Podman image resolution for spawn (primarily for isolated tests). */
    resolvePodmanImage?: typeof resolveImageForSpawnAsync;
    /** Override how the state of the Podman image build is read (primarily for isolated tests). */
    readBuildStatus?: typeof readBuildStatus;
    /** Override settings reader (primarily for isolated tests). */
    readSetting?: typeof getSetting;
    /** Explicit `pi-ws-server` peer WS URL override (primarily for isolated tests). */
    wsHubUrl?: string;
    /** Explicit `pi-ws-server` bearer token override (primarily for isolated tests). */
    wsHubToken?: string;
    /** Brief wait for published `ws-hub` client readiness before `coms_auto_start` falls back (default 2000ms). */
    autoStartWsWaitMs?: number;
    /** Override orphan supervisor/container discovery for `coms_peer_kill` (primarily for isolated tests). */
    discoverOrphanPeers?: (args: {
        records: readonly any[];
        comsDir: string;
        request: { name?: string; project?: string; all?: boolean };
    }) => Promise<DiscoveredOrphanPeer[]> | DiscoveredOrphanPeer[];
    /** Override low-level kill dispatch hooks for `coms_peer_kill` (primarily for isolated tests). */
    killDeps?: ExecutePeerKillDeps;
}

interface PeerSpawnParams {
    cname?: string | null;
    purpose?: string | null;
    project?: string | null;
    cwd?: string | null;
    session?: string | null;
    provider?: string | null;
    model?: string | null;
    sandbox?: "off" | "podman" | null;
    machine?: string | null;
    wakeOnJoin?: boolean;
    onSpawnFailure?: () => void;
    tagWaitlistOnCap?: boolean;
    waitlistSessionId?: string | null;
    signal?: AbortSignal;
}

export interface RegisteredComs {
    runtime: ComsPeerRuntime;
    getRegistry: (cwdOverride?: string) => ComsRegistry;
    revivePeer: (row: RegistryRow) => Promise<RevivePeerOutcome>;
}

export function registerComs(pi: ExtensionAPI, options: RegisterComsOptions = {}): RegisteredComs {
    const PERSIST_KEY = "coms-state";
    let active = false;
    let flagValues = new Map<string, any>();
    let extra: Record<string, any> = {};
    let activation: Promise<{ ok: boolean; message: string }> | null = null;
    let pendingShutdown: Promise<void> | null = null;
    let liveCtx: any = null;
    let cachedRegistry: ComsRegistry | null = null;
    let cachedHistoryReader: { path: string; reader: ReturnType<typeof createTailHistoryReader> } | null = null;
    let pidashUnsubscribe: (() => void) | null = null;
    let settingsChangedUnsubscribe: (() => void) | null = null;
    let autoStartEpoch = 0;
    let autoStartInFlight: Promise<void> | null = null;
    let autoStartInFlightEpoch: number | null = null;
    let autoStartWsUnsubs: Array<() => void> = [];
    let autoStartWelcomeUnsub: (() => void) | null = null;
    let podmanBuildPollTimer: ReturnType<typeof setInterval> | null = null;
    let podmanReadyClearTimer: ReturnType<typeof setTimeout> | null = null;
    let pidashInterested = false;
    let pidashPeersDebounceTimer: ReturnType<typeof setTimeout> | null = null;
    const PIDASH_PEERS_DEBOUNCE_MS = 600;
    /** In-flight peer revives keyed by `project::name`, tagged per launch token so an older exit never clears a newer claim. */
    const revivingPeers = new Map<string, { claimedAt: number; token: symbol }>();
    const REVIVE_CLAIM_TTL_MS = 45_000;
    const spawnProcessFn = options.spawnProcess ?? spawn;
    const spawnRemotePeerFn = options.spawnRemotePeer ?? spawnRemoteSupervisedPeer;
    const resolvePodmanImageFn = options.resolvePodmanImage ?? resolveImageForSpawnAsync;
    const readSettingFn = options.readSetting ?? getSetting;

    const clearPodmanBuildTimers = (): void => {
        if (podmanBuildPollTimer) {
            clearInterval(podmanBuildPollTimer);
            podmanBuildPollTimer = null;
        }
        if (podmanReadyClearTimer) {
            clearTimeout(podmanReadyClearTimer);
            podmanReadyClearTimer = null;
        }
    };

    const emitPodmanBuildStatus = (
        ctx: any,
        payload: { state: "building" | "ready" | "error" | "idle"; targetTag: string | null; logPath?: string; error?: string | null },
    ): void => {
        try { pi.events.emit("pidash:podman-build-status", payload); } catch { /* pidash not loaded */ }
        if (!ctx?.hasUI || !isLiveExtensionCtx(ctx)) return;
        try {
            if (payload.state === "building") {
                ctx.ui.setStatus("7-podman-peer", ctx.ui.theme.fg("accent", "🐳 Building peer image…"));
            } else if (payload.state === "ready") {
                ctx.ui.setStatus("7-podman-peer", ctx.ui.theme.fg("success", "✓ Peer image ready"));
                if (podmanReadyClearTimer) clearTimeout(podmanReadyClearTimer);
                podmanReadyClearTimer = setTimeout(() => {
                    podmanReadyClearTimer = null;
                    try {
                        if (liveCtx?.hasUI && isLiveExtensionCtx(liveCtx)) liveCtx.ui.setStatus("7-podman-peer", undefined);
                    } catch { /* ignore */ }
                }, 8000);
                podmanReadyClearTimer.unref?.();
            } else {
                ctx.ui.setStatus("7-podman-peer", undefined);
            }
        } catch { /* ignore stale ctx */ }
    };

    /** Tells the agent something that it would otherwise never learn. */
    const reportPeerProblem = (content: string): void => {
        try {
            pi.sendMessage({ customType: "coms-peer-problem", content, display: true }, { deliverAs: "followUp", triggerTurn: true });
        } catch (err: unknown) {
            log.warn("coms_peer_problem_not_reported", { error: err instanceof Error ? err.message : String(err) });
        }
    };

    /** Peers that start by themselves when the image is built, by project and name. An entry stays until its start is over, so it can be cancelled. */
    const waitingForImage = new Map<string, { params: PeerSpawnParams; cancel: AbortController; starting: boolean }>();

    const waitForImage = (params: PeerSpawnParams): void => {
        const key = peerKey(params);
        waitingForImage.get(key)?.cancel.abort();
        const cancel = new AbortController();
        waitingForImage.set(key, { params: { ...params, signal: cancel.signal }, cancel, starting: false });
    };

    const cancelWaitingPeers = (matches: (peer: PeerSpawnParams) => boolean = () => true): PeerSpawnParams[] => {
        const cancelled = [...waitingForImage].filter(([, { params }]) => matches(params));
        for (const [key, { cancel }] of cancelled) {
            cancel.abort();
            waitingForImage.delete(key);
        }
        return cancelled.map(([, { params }]) => params);
    };

    const startPeersWaitingForImage = async (build: { state: string; error?: string | null; logPath?: string }): Promise<void> => {
        for (const [key, entry] of [...waitingForImage]) {
            if (entry.starting || entry.cancel.signal.aborted) continue;
            entry.starting = true;
            const result = build.state === "ready"
                ? await spawnSupervisedPeer(entry.params)
                : { ok: false, message: `the Podman peer image could not be built${build.error ? ` (${build.error})` : ""}. Log: ${build.logPath}` };
            // When this peer needs yet another image, it has a new entry by now.
            if (waitingForImage.get(key) === entry) waitingForImage.delete(key);
            if (!result.ok && !entry.cancel.signal.aborted) reportPeerProblem(`Peer "${entry.params.cname}" was not started: ${result.message}`);
        }
    };

    const trackPodmanBuildProgress = (ctx: any, targetTag: string | null, logPath: string): void => {
        emitPodmanBuildStatus(ctx, { state: "building", targetTag, logPath });
        if (podmanBuildPollTimer) return;
        podmanBuildPollTimer = setInterval(() => {
            const snap = (options.readBuildStatus ?? readBuildStatus)();
            if (snap.state === "building") return;
            if (podmanBuildPollTimer) {
                clearInterval(podmanBuildPollTimer);
                podmanBuildPollTimer = null;
            }
            emitPodmanBuildStatus(liveCtx ?? ctx, {
                state: snap.state,
                targetTag: snap.targetTag ?? targetTag,
                logPath: snap.logPath || logPath,
                error: snap.error ?? null,
            });
            void startPeersWaitingForImage(snap);
        }, 5000);
        podmanBuildPollTimer.unref?.();
    };

    const maybePrewarmPodmanPeerImage = (cwd: string, ctx: any): void => {
        if (isHeadlessChildSession()) return;
        let mode: string;
        try {
            mode = String(getSetting(cwd, "coms_peer_sandbox") || "off");
        } catch {
            return;
        }
        if (mode !== "podman") return;
        // Run fully async off the session_start / settings event tick so interactive TUI never stalls.
        setImmediate(() => {
            const baseImage = String(getSetting(cwd, "coms_peer_sandbox_base_image") || "");
            void startBackgroundPeerImageBuildAsync({ baseImage: baseImage || undefined })
                .then((bg) => {
                    if (bg.status === "building") {
                        trackPodmanBuildProgress(ctx, bg.targetTag, bg.logPath);
                    } else if (bg.status === "error") {
                        log.warn("podman_prewarm_failed", { error: bg.error });
                    }
                })
                .catch((err: unknown) => {
                    log.warn("podman_prewarm_threw", { error: err instanceof Error ? err.message : String(err) });
                });
        });
    };

    const getTailHistoryReader = () => {
        const histPath = getRegistry().historyPath();
        if (!cachedHistoryReader || cachedHistoryReader.path !== histPath) {
            cachedHistoryReader = { path: histPath, reader: createTailHistoryReader(histPath) };
        }
        return cachedHistoryReader.reader;
    };

    const getRegistry = (cwdOverride?: string): ComsRegistry => {
        const dir = options.comsDir || resolveComsDir(cwdOverride ?? liveCtx?.cwd ?? process.cwd());
        if (!cachedRegistry || cachedRegistry.comsDir !== dir) {
            cachedRegistry = new ComsRegistry(dir);
        }
        return cachedRegistry;
    };

    const runtime = createComsPeerRuntime(pi, {
        deferred: true,
        inactiveMessage: "⚠️ coms not active. Call `coms_start` first.",
        getFlag: (name) => flagValues.get(name),
        comsDir: options.comsDir,
        sessionId: options.sessionId,
        allowSubagentChild: options.allowSubagentChild,
        registerSignalHandlers: options.registerSignalHandlers,
        reloadQueueTtlMs: options.reloadQueueTtlMs,
        pendingSpawnTtlMs: options.pendingSpawnTtlMs,
        stalledIdleWakeMs: options.stalledIdleWakeMs,
        wsHubUrl: options.wsHubUrl,
        wsHubToken: options.wsHubToken,
        onPeersChanged: () => schedulePidashComsSnapshot(),
        onCoordinationEvent: (event) => {
            if (event === "coms.slot.released" || event === "coms.peer.left") {
                peerSlotWaitlist.notifySlotReleased(event);
            }
            schedulePidashComsSnapshot();
        },
    });

    const gatedTools = new Set<string>(runtime.gatedToolNames);

    const persistCurrentState = (): void => {
        persistState(pi, PERSIST_KEY, { active, flagValues, extra });
    };

    const onComsWidgetShortcut = (ctx: any) => {
        if (!isLiveExtensionCtx(ctx)) return;
        const cwd = ctx?.cwd || process.cwd();
        const next = cycleWidgetMode("coms", cwd);
        emitIfLive(pi, WIDGET_MODE_CHANGED_EVENT, { widget: "coms", mode: next, cwd });
        log.info("coms_widget_shortcut_cycled", { mode: next });
    };
    registerWidgetShortcut(
        pi,
        "widget_coms_shortcut",
        process.cwd(),
        "Collapse/expand coms widget",
        onComsWidgetShortcut,
    );

    let activeSessionKey: string | undefined;
    const syncComsActive = (nextActive: boolean, ctx?: any, peerName?: string): void => {
        const nextKey = ctx ? resolveBridgeSessionKey(ctx) : (activeSessionKey ?? resolveBridgeSessionKey(liveCtx));
        if (activeSessionKey && activeSessionKey !== nextKey) {
            setComsActive(false, activeSessionKey);
        }
        activeSessionKey = nextKey;
        setComsActive(nextActive, nextKey, nextActive ? peerName : undefined);
    };

    const clearPidashPeersDebounce = (): void => {
        if (pidashPeersDebounceTimer) {
            clearTimeout(pidashPeersDebounceTimer);
            pidashPeersDebounceTimer = null;
        }
    };

    let cachedHubRows: RegistryRow[] = [];
    let cachedSupervisionRecords: SupervisionRecord[] = [];
    let cachedSpawnSlots: SpawnSlotReservation[] = [];
    let cachedSpawnWaiters: SpawnSlotWaiter[] = [];

    const emitPidashComsSnapshot = async (scopeOverride: "project" | "all" = "all", requestId?: string): Promise<void> => {
        try {
            const ownProj = ownProject();
            const snap = await fetchHubSnapshot();
            const records = snap?.supervisionRecords ?? cachedSupervisionRecords;
            const supervisedKeys = supervisedPeerKeys(records);
            const hubRows = snap?.rows ?? cachedHubRows;
            const allLiveRows = attachCreatedBy(hubRows, records);
            const activeSupervised = listActiveSupervisedPeers(records, allLiveRows);
            const activeKeySet = new Set(activeSupervised.map((p) => `${p.project}::${p.name}`));
            const pendingSlots = (snap?.spawnSlots ?? cachedSpawnSlots).filter(
                (s) => !activeKeySet.has(`${s.project}::${s.name}`),
            );
            const activeSupervisedPeers = snap?.activeSupervisedPeers ?? (activeSupervised.length + pendingSlots.length);
            const maxConcurrentPeers = readMaxConcurrentPeers(liveCtx?.cwd || process.cwd());
            const hubWaiterCount = snap ? snap.spawnWaiters : cachedSpawnWaiters.length;
            const spawnWaiters = Math.max(hubWaiterCount, peerSlotWaitlist.isWaiting() ? 1 : 0);
            const waitingForSlot = spawnWaiters > 0;
            const selfInfo = runtime.getSelf();
            const selfObj = selfInfo
                ? {
                      name: selfInfo.name,
                      purpose: String(flagValues.get("purpose") ?? ""),
                      project: selfInfo.project,
                      endpoint: selfInfo.endpoint,
                  }
                : null;
            const configuredMachines = readConfiguredRemoteMachines(liveCtx?.cwd || process.cwd());
            const rowsWithAttach = allLiveRows.map((row) => {
                const attachCommand = resolveRemoteAttachCommand(row, configuredMachines);
                return attachCommand ? { ...row, attachCommand } : row;
            });
            const allPayload = buildPidashComsPeersPayload({
                rows: rowsWithAttach,
                cards: runtime.getPeerCards(),
                supervisedKeys,
                self: selfObj,
                scope: "all",
                ownProject: ownProj,
                activeSupervisedPeers,
                maxConcurrentPeers,
                spawnWaiters,
                waitingForSlot,
            });
            const scopedPeers = scopeOverride === "project"
                ? allPayload.peers.filter((p) => p.project === ownProj)
                : allPayload.peers;
            const stoppedRows = listStoppedSupervisedPeers(records, allLiveRows, {
                project: scopeOverride === "project" ? ownProj : undefined,
            });
            const stoppedPeers = stoppedRows.map((p) => ({
                name: p.name,
                project: p.project,
                purpose: p.purpose || "",
                cwd: p.cwd || "",
                stopped: true,
                supervised: true,
                ...(p.remote === true ? { remote: true } : {}),
                ...(p.machine ? { machine: p.machine } : {}),
            }));
            pi.events.emit("pidash:coms-peers", {
                ...allPayload,
                scope: scopeOverride,
                peers: scopedPeers,
                stoppedPeers,
                // Always include the full live peer list so multi-tab browsers
                // apply their own tab-local scope without clobbering each other (#1481).
                allPeers: allPayload.peers,
                ...(requestId ? { requestId } : {}),
            });
        } catch (err) {
            log.warn("pidash_coms_snapshot_failed", { error: err instanceof Error ? err.message : String(err) });
        }
    };

    const schedulePidashComsSnapshot = (): void => {
        if (!pidashInterested) return;
        if (pidashPeersDebounceTimer) return;
        pidashPeersDebounceTimer = setTimeout(() => {
            pidashPeersDebounceTimer = null;
            if (!pidashInterested) return;
            void emitPidashComsSnapshot("all");
        }, PIDASH_PEERS_DEBOUNCE_MS);
        pidashPeersDebounceTimer.unref?.();
    };

    const readMaxConcurrentPeers = (cwd?: string): number => {
        try {
            const configured = Number(readSettingFn(cwd || liveCtx?.cwd || process.cwd(), "coms_max_concurrent_peers"));
            if (Number.isInteger(configured) && configured >= 0) return configured;
        } catch { /* default 5 */ }
        return 5;
    };

    const readRemoteMachinesEnabled = (cwd?: string): boolean => {
        try {
            return readSettingFn(cwd || liveCtx?.cwd || process.cwd(), "remote_machines_enabled") === true;
        } catch { /* default false */ }
        return false;
    };

    let cachedPoolCapacity: PeerPoolCapacityBreakdown | null = null;

    const getHubOrFallbackPoolCapacity = (
        cwdOverride?: string,
        hubCap?: PeerPoolCapacityBreakdown | null,
    ): { capacity: PeerPoolCapacityBreakdown; remoteEnabled: boolean } => {
        const cwd = cwdOverride || waitlistCwd || liveCtx?.cwd || process.cwd();
        const remoteEnabled = readRemoteMachinesEnabled(cwd);
        const effective = hubCap ?? cachedPoolCapacity;
        if (effective) {
            return { capacity: effective, remoteEnabled };
        }
        const localMax = readMaxConcurrentPeers(cwd);
        const machines = readConfiguredRemoteMachines(cwd);
        let placementPreference: "local" | "remote" = "local";
        try {
            placementPreference = normalizePeerPlacementPreference(readSettingFn(cwd, "coms_peer_placement_preference"));
        } catch { /* default "local" */ }
        const activeLocal = listActiveSupervisedPeers(cachedSupervisionRecords, cachedHubRows).filter((p) => p.remote !== true).length;
        return {
            remoteEnabled,
            capacity: computePeerPoolCapacity({
                localActive: activeLocal,
                localMax,
                remoteMachinesEnabled: remoteEnabled,
                machines,
                placementPreference,
            }),
        };
    };

    let waitlistCwd: string | undefined;
    const checkPeerSlotCapacity = async () => {
        const snap = await fetchHubSnapshot();
        const { capacity, remoteEnabled } = getHubOrFallbackPoolCapacity(waitlistCwd, snap?.poolCapacity ?? null);
        const checkTarget = (machine?: string) => {
            const trimmed = (machine ?? "").trim();
            if (!trimmed) {
                return {
                    available: hasEligiblePoolCapacity(capacity, remoteEnabled),
                    activeCount: capacity.total.active,
                    maxPeers: capacity.total.max,
                };
            }
            if (trimmed.toLowerCase() === "local") {
                return {
                    available: capacity.local.max === 0 || capacity.local.active < capacity.local.max,
                    activeCount: capacity.local.active,
                    maxPeers: capacity.local.max,
                };
            }
            const target = capacity.machines.find((m) => m.alias === trimmed);
            return {
                available: remoteEnabled && Boolean(target?.enabled) && (target?.active ?? 0) < (target?.max ?? 0),
                activeCount: target?.active ?? 0,
                maxPeers: target?.max ?? 0,
            };
        };
        return {
            available: hasEligiblePoolCapacity(capacity, remoteEnabled),
            activeCount: capacity.total.active,
            maxPeers: capacity.total.max,
            checkTarget,
        };
    };

    const resolveWaiterSessionId = (ctxOverride?: any): string | null => {
        const useCtx = ctxOverride ?? liveCtx;
        const raw =
            useCtx?.sessionManager?.getSessionId?.() ||
            activeSessionKey ||
            options.sessionId ||
            process.env.__PI_CONFIG_SESSION_ID ||
            "";
        const trimmed = typeof raw === "string" ? raw.trim() : "";
        return trimmed || null;
    };

    const registerWaiterOnHub = async (payload: {
        token: string;
        sessionId?: string | null;
        pending: Array<{ name: string; project?: string; cwd?: string; model?: string }>;
    }): Promise<void> => {
        const params = {
            token: payload.token,
            ...(payload.sessionId ? { sessionId: payload.sessionId } : {}),
            ownerPid: process.pid,
            pending: payload.pending,
            ...(options.slotWaitlistTtlMs ? { ttlMs: options.slotWaitlistTtlMs } : {}),
        };
        const activeHub = runtime.getWsHubClient();
        if (activeHub?.isConnected()) {
            try {
                await activeHub.rpc("coms", "waiter.register", params, { timeoutMs: 2_000 });
                return;
            } catch { /* fall through to HTTP */ }
        }
        await registerWsHubSpawnWaiter(params, {
            wsHubUrl: options.wsHubUrl,
            wsHubToken: options.wsHubToken,
        });
    };

    const cancelWaiterOnHub = async (token: string): Promise<void> => {
        const activeHub = runtime.getWsHubClient();
        if (activeHub?.isConnected()) {
            try {
                await activeHub.rpc("coms", "waiter.cancel", { token }, { timeoutMs: 2_000 });
                return;
            } catch { /* fall through to HTTP */ }
        }
        await cancelWsHubSpawnWaiter(token, {
            wsHubUrl: options.wsHubUrl,
            wsHubToken: options.wsHubToken,
        });
    };

    const peerSlotWaitlist = createPeerSlotWaitlist({
        getSessionId: () => resolveWaiterSessionId(),
        checkCapacity: checkPeerSlotCapacity,
        registerWaiter: registerWaiterOnHub,
        cancelWaiter: cancelWaiterOnHub,
        onSlotAvailable: ({ message }) => {
            try {
                pi.sendUserMessage(message, { deliverAs: "followUp" });
            } catch (err: unknown) {
                log.warn("coms_peer_slot_notify_send_failed", {
                    error: err instanceof Error ? err.message : String(err),
                });
            }
        },
        onWaitlistChanged: () => {
            schedulePidashComsSnapshot();
        },
        debounceMs: options.slotWaitlistDebounceMs,
        pollIntervalMs: options.slotWaitlistPollMs,
        entryTtlMs: options.slotWaitlistTtlMs,
        logger: log,
    });

    const ensurePidashRegistration = (): void => {
        if (pidashUnsubscribe) return;
        try {
            const registerWithPidash = () => {
                pi.events.emit("pidash:register-command", { name: "coms", handler: comsCmdHandler });
            };
            const unsubs: Array<() => void> = [];
            const addUnsub = (u: unknown) => {
                if (typeof u === "function") unsubs.push(u as () => void);
            };
            addUnsub(pi.events.on("pidash:request-commands", registerWithPidash));
            addUnsub(
                pi.events.on("pidash:coms-peers-request", (data: unknown) => {
                    const req = data as { scope?: string; requestId?: string } | undefined;
                    const scope: "project" | "all" = req?.scope === "all" ? "all" : "project";
                    const requestId = typeof req?.requestId === "string" ? req.requestId : undefined;
                    pidashInterested = true;
                    clearPidashPeersDebounce();
                    log.debug("pidash_coms_peers_request", { scope });
                    void emitPidashComsSnapshot(scope, requestId);
                }),
            );
            addUnsub(
                pi.events.on("pidash:coms-kill", async (data: unknown) => {
                    const req = data as { requestId?: string; name?: string; project?: string; scope?: string } | undefined;
                    const name = typeof req?.name === "string" ? req.name.trim() : "";
                    const project = typeof req?.project === "string" && req.project.trim() ? req.project.trim() : ownProject();
                    const scope: "project" | "all" = req?.scope === "all" ? "all" : "project";
                    pidashInterested = true;
                    if (!name) {
                        pi.events.emit("pidash:coms-kill-result", {
                            requestId: req?.requestId,
                            ok: false,
                            killed: 0,
                            message: "Peer name required.",
                        });
                        return;
                    }
                    const hubRows = await fetchHubRows(project);
                    const result = await killPeersAsync({ name, project }, hubRows);
                    if (result.pendingRemoteKills) await result.pendingRemoteKills;
                    if (result.killedEntries.length > 0) {
                        await revokePeerWsTokens(result.killedEntries, {
                            wsHubUrl: options.wsHubUrl,
                            wsHubToken: options.wsHubToken,
                        });
                    }
                    log.info("pidash_coms_kill", { name, project, killed: result.killed });
                    pi.events.emit("pidash:coms-kill-result", {
                        requestId: req?.requestId,
                        ok: result.killed > 0,
                        killed: result.killed,
                        message: result.text,
                        name,
                        project,
                    });
                    clearPidashPeersDebounce();
                    void emitPidashComsSnapshot(scope);
                }),
            );
            addUnsub(
                pi.events.on("pidash:coms-revive", async (data: unknown) => {
                    const req = data as { requestId?: string; name?: string; project?: string; scope?: string } | undefined;
                    const name = typeof req?.name === "string" ? req.name.trim() : "";
                    const rawProject = typeof req?.project === "string" ? req.project.trim() : "";
                    const explicitProject = rawProject && rawProject.toLowerCase() !== "all" ? rawProject : undefined;
                    const scope: "project" | "all" =
                        explicitProject ? "project" : req?.scope === "all" || rawProject.toLowerCase() === "all" ? "all" : "project";
                    const targetProject = explicitProject ?? (scope === "all" ? undefined : ownProject());
                    pidashInterested = true;
                    if (!name) {
                        pi.events.emit("pidash:coms-revive-result", {
                            requestId: req?.requestId,
                            ok: false,
                            message: "Peer name required.",
                        });
                        return;
                    }
                    try {
                        const liveRows = (await fetchHubRows()) ?? cachedHubRows;
                        const liveMatches = liveRows.filter(
                            (r) => r.name === name && (!targetProject || r.project === targetProject),
                        );
                        const stoppedMatches = listStoppedSupervisedPeers(readSupervisionRecords(), liveRows, {
                            project: targetProject,
                        }).filter((r) => r.name === name);

                        if (targetProject) {
                            if (liveMatches.length > 0) {
                                pi.events.emit("pidash:coms-revive-result", {
                                    requestId: req?.requestId,
                                    ok: false,
                                    name,
                                    project: liveMatches[0].project,
                                    message: `Peer "${name}" is already running in project "${liveMatches[0].project}".`,
                                });
                                return;
                            }
                        } else if (stoppedMatches.length > 1) {
                            const projects = stoppedMatches.map((r) => r.project).join(", ");
                            pi.events.emit("pidash:coms-revive-result", {
                                requestId: req?.requestId,
                                ok: false,
                                name,
                                message: `Multiple stopped peers named "${name}" exist across projects (${projects}). Specify a project.`,
                            });
                            return;
                        } else if (stoppedMatches.length === 0 && liveMatches.length > 0) {
                            pi.events.emit("pidash:coms-revive-result", {
                                requestId: req?.requestId,
                                ok: false,
                                name,
                                project: liveMatches[0].project,
                                message: `Peer "${name}" is already running in project "${liveMatches[0].project}".`,
                            });
                            return;
                        }

                        const targetRow = stoppedMatches[0];
                        if (!targetRow) {
                            pi.events.emit("pidash:coms-revive-result", {
                                requestId: req?.requestId,
                                ok: false,
                                name,
                                project: targetProject ?? ownProject(),
                                message: `No stopped supervised peer named "${name}" found to revive.`,
                            });
                            return;
                        }
                        const outcome = await revivePeer(targetRow);
                        if (outcome.ok) {
                            log.info("pidash_coms_revive_ok", { name: targetRow.name, project: targetRow.project, pid: outcome.pid ?? null });
                            pi.events.emit("pidash:coms-revive-result", {
                                requestId: req?.requestId,
                                ok: true,
                                name: targetRow.name,
                                project: targetRow.project,
                                pid: outcome.pid ?? null,
                                message: outcome.message,
                            });
                        } else {
                            log.warn("pidash_coms_revive_failed", { name: targetRow.name, project: targetRow.project, reason: outcome.reason });
                            pi.events.emit("pidash:coms-revive-result", {
                                requestId: req?.requestId,
                                ok: false,
                                name: targetRow.name,
                                project: targetRow.project,
                                message: outcome.reason,
                            });
                        }
                        clearPidashPeersDebounce();
                        emitPidashComsSnapshot(scope);
                    } catch (err) {
                        const reason = err instanceof Error ? err.message : String(err);
                        log.warn("pidash_coms_revive_error", { name, project: targetProject ?? null, error: reason });
                        pi.events.emit("pidash:coms-revive-result", {
                            requestId: req?.requestId,
                            ok: false,
                            name,
                            project: targetProject ?? ownProject(),
                            message: reason,
                        });
                    }
                }),
            );
            pidashUnsubscribe = () => {
                clearPidashPeersDebounce();
                pidashInterested = false;
                for (const u of unsubs) {
                    try { u(); } catch { /* ignore */ }
                }
            };
            registerWithPidash();
        } catch (err) {
            log.warn("pidash_command_register_failed", { error: err instanceof Error ? err.message : String(err) });
        }
    };

    const shouldAutoStartComs = (evt: any, ctx: any): boolean => {
        const reason = evt?.reason;
        if (typeof reason !== "string" || !AUTO_START_SESSION_REASONS.has(reason)) {
            log.debug("coms_auto_start_skipped", { reason: "session_reason", evtReason: reason ?? null });
            return false;
        }
        if (process.env.PI_SUBAGENT_CHILD === "1") {
            log.debug("coms_auto_start_skipped", { reason: "subagent_child" });
            return false;
        }
        if (process.env.PI_COMS_SUPERVISED_PEER === "1") {
            log.debug("coms_auto_start_skipped", { reason: "supervised_peer" });
            return false;
        }
        if (ctx?.mode !== "tui" || ctx?.hasUI !== true) {
            log.debug("coms_auto_start_skipped", {
                reason: "non_tui",
                mode: ctx?.mode ?? null,
                hasUI: Boolean(ctx?.hasUI),
            });
            return false;
        }
        if (isPiOneshotInvocation()) {
            log.debug("coms_auto_start_skipped", { reason: "oneshot_argv" });
            return false;
        }
        const cwd = ctx?.cwd || process.cwd();
        let enabled = false;
        try {
            enabled = getSetting(cwd, "coms_auto_start") === true;
        } catch (err: unknown) {
            log.warn("coms_auto_start_setting_read_failed", {
                cwd,
                error: err instanceof Error ? err.message : String(err),
            });
            return false;
        }
        if (!enabled) {
            log.debug("coms_auto_start_skipped", { reason: "setting_disabled", cwd });
            return false;
        }
        return true;
    };

    const collectCliFlagParts = (opts: {
        includeCname?: boolean;
        includeProject?: boolean;
        includeEnvPurpose?: boolean;
    } = {}): { flagParts: string[]; directOverrides: Partial<ComsPeerFlagOverrides> } => {
        const flagParts: string[] = [];
        const directOverrides: Partial<ComsPeerFlagOverrides> = {};
        const flagNames: Array<"cname" | "project" | "color"> = [];
        if (opts.includeCname) flagNames.push("cname");
        if (opts.includeProject) flagNames.push("project");
        flagNames.push("color");
        for (const flagName of flagNames) {
            const value = pi.getFlag(flagName);
            if (typeof value === "string" && value) flagParts.push(`--${flagName}`, value);
        }
        const cliPurpose = pi.getFlag("purpose");
        if (typeof cliPurpose === "string" && cliPurpose) {
            directOverrides.purpose = cliPurpose;
        } else if (
            opts.includeEnvPurpose
            && process.env.PI_COMS_SUPERVISED_PEER === "1"
            && typeof process.env.PI_PEER_PURPOSE === "string"
            && process.env.PI_PEER_PURPOSE
            && process.env.PI_PEER_CNAME === pi.getFlag("cname")
            && process.env.PI_PEER_PROJECT === pi.getFlag("project")
        ) {
            directOverrides.purpose = process.env.PI_PEER_PURPOSE;
        }
        if (pi.getFlag("explicit") === true) flagParts.push("--explicit");
        return { flagParts, directOverrides };
    };

    const readLastPersistedComsState = (ctx: any): { active: boolean; flags: Record<string, any>; extra: Record<string, any> } | null => {
        const entries = ctx?.sessionManager?.getEntries?.() ?? [];
        let last: { active: boolean; flags: Record<string, any>; extra: Record<string, any> } | null = null;
        for (const entry of entries) {
            if (entry.type === "custom" && entry.customType === PERSIST_KEY) {
                last = {
                    active: entry.data?.active === true,
                    flags: entry.data?.flags || {},
                    extra: entry.data?.extra || {},
                };
            }
        }
        return last;
    };

    let widgetShortcutEpoch = 0;
    let selfReloadQueuedForTurn = false;

    const resolveComsWsHubOpts = (cwdOverride?: string): { wsHubUrl?: string; wsHubToken?: string } => {
        if (options.wsHubUrl) {
            return { wsHubUrl: options.wsHubUrl, wsHubToken: options.wsHubToken };
        }
        if (process.env.PI_WS_URL?.trim() || process.env.PI_WS_HOST?.trim()) {
            return { wsHubUrl: options.wsHubUrl, wsHubToken: options.wsHubToken };
        }
        const cwd = cwdOverride || liveCtx?.cwd || process.cwd();
        const remoteCfg = getRemoteHubConfig(cwd);
        if (remoteCfg?.url) {
            return {
                wsHubUrl: remoteCfg.url,
                wsHubToken: options.wsHubToken ?? (remoteCfg.token || undefined),
            };
        }
        return { wsHubUrl: options.wsHubUrl, wsHubToken: options.wsHubToken };
    };

    const getConnectedWsHubClient = (ctx?: any): WsHubClient | null => {
        const runtimeClient = runtime.getWsHubClient();
        if (runtimeClient?.isConnected()) return runtimeClient;
        if (options.wsHubUrl) return null;
        const useCtx = ctx ?? liveCtx;
        const bridgeKey = useCtx ? resolveBridgeSessionKey(useCtx) : DEFAULT_BRIDGE_SESSION_KEY;
        const exact = publishedWsHubClient(bridgeKey);
        if (exact?.isConnected()) return exact;
        if (bridgeKey !== DEFAULT_BRIDGE_SESSION_KEY) {
            const fallback = publishedWsHubClient(DEFAULT_BRIDGE_SESSION_KEY);
            if (fallback?.isConnected()) return fallback;
        }
        return null;
    };

    const waitForConnectedWsHubClient = async (ctx: any, timeoutMs: number): Promise<WsHubClient | null> => {
        const already = getConnectedWsHubClient(ctx);
        if (already) return already;
        if (options.wsHubUrl) return null;
        const bridgeKey = ctx ? resolveBridgeSessionKey(ctx) : DEFAULT_BRIDGE_SESSION_KEY;
        if (!hasPublishedWsHubClientProvider(bridgeKey)) return null;
        const deadline = Date.now() + Math.max(0, timeoutMs);
        const published = await waitForPublishedWsHubClient(bridgeKey, Math.max(0, timeoutMs), ctx);
        if (!published) return null;
        if (published.isConnected()) return published;
        const remaining = deadline - Date.now();
        if (remaining <= 0) return null;
        return await new Promise<WsHubClient | null>((resolve) => {
            let settled = false;
            let offWelcome: (() => void) | null = null;
            const finish = (client: WsHubClient | null) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                try { offWelcome?.(); } catch { /* ignore */ }
                resolve(client);
            };
            const timer = setTimeout(() => finish(published.isConnected() ? published : null), remaining);
            timer.unref?.();
            offWelcome = published.onWelcome(() => finish(published));
            if (published.isConnected()) finish(published);
        });
    };

    const clearDeferredAutoStart = (): void => {
        if (autoStartWelcomeUnsub) {
            try { autoStartWelcomeUnsub(); } catch { /* ignore */ }
            autoStartWelcomeUnsub = null;
        }
        for (const unsub of autoStartWsUnsubs.splice(0)) {
            try { unsub(); } catch { /* ignore */ }
        }
    };

    const armDeferredAutoStart = (evt: any, ctx: any, epoch: number): void => {
        clearDeferredAutoStart();
        const bridgeKey = ctx ? resolveBridgeSessionKey(ctx) : DEFAULT_BRIDGE_SESSION_KEY;
        const subscribedKeys = new Set<string>([bridgeKey]);
        if (bridgeKey !== DEFAULT_BRIDGE_SESSION_KEY) {
            subscribedKeys.add(DEFAULT_BRIDGE_SESSION_KEY);
        }

        const triggerIfReady = (candidateClient: WsHubClient | null) => {
            if (epoch !== autoStartEpoch || active || extra.stoppedByUser === true) {
                clearDeferredAutoStart();
                return;
            }
            if (!candidateClient) return;
            if (candidateClient.isConnected()) {
                void runAutoStartForSession(evt, liveCtx ?? ctx, epoch, "ws_hub_ready");
                return;
            }
            if (autoStartWelcomeUnsub) {
                try { autoStartWelcomeUnsub(); } catch { /* ignore */ }
                autoStartWelcomeUnsub = null;
            }
            autoStartWelcomeUnsub = candidateClient.onWelcome(() => {
                if (epoch !== autoStartEpoch || active || extra.stoppedByUser === true) {
                    clearDeferredAutoStart();
                    return;
                }
                void runAutoStartForSession(evt, liveCtx ?? ctx, epoch, "ws_hub_ready");
            });
            if (candidateClient.isConnected()) {
                void runAutoStartForSession(evt, liveCtx ?? ctx, epoch, "ws_hub_ready");
            }
        };

        for (const key of subscribedKeys) {
            autoStartWsUnsubs.push(
                onWsHubClientChanged((nextClient) => {
                    triggerIfReady(nextClient);
                }, key),
            );
        }

        const onClientEvent = (data: unknown) => {
            if (epoch !== autoStartEpoch || active || extra.stoppedByUser === true) {
                clearDeferredAutoStart();
                return;
            }
            if (!data || typeof data !== "object") return;
            const payload = data as { client?: WsHubClient | null; sessionKey?: string; sessionId?: string };
            const eventKey =
                typeof payload.sessionKey === "string" && payload.sessionKey.trim()
                    ? payload.sessionKey.trim()
                    : typeof payload.sessionId === "string" && payload.sessionId.trim()
                        ? payload.sessionId.trim()
                        : "";
            if (eventKey && !subscribedKeys.has(eventKey)) return;
            triggerIfReady(payload.client ?? getConnectedWsHubClient(liveCtx ?? ctx));
        };

        try {
            const offConnected = pi.events?.on?.("ws-hub:connected", onClientEvent);
            if (typeof offConnected === "function") autoStartWsUnsubs.push(offConnected);
            const offReady = pi.events?.on?.("ws-hub:client-ready", onClientEvent);
            if (typeof offReady === "function") autoStartWsUnsubs.push(offReady);
            const offChanged = pi.events?.on?.("ws-hub:client-changed", onClientEvent);
            if (typeof offChanged === "function") autoStartWsUnsubs.push(offChanged);
        } catch (err) {
            log.debug("coms_auto_start_ws_event_subscribe_failed", {
                error: err instanceof Error ? err.message : String(err),
            });
        }

        // Close any narrow race where ws-hub published or connected while we were setting up listeners.
        if (!options.wsHubUrl) {
            const currentPublished =
                publishedWsHubClient(bridgeKey) ??
                (bridgeKey !== DEFAULT_BRIDGE_SESSION_KEY ? publishedWsHubClient(DEFAULT_BRIDGE_SESSION_KEY) : null);
            if (currentPublished) {
                triggerIfReady(currentPublished);
            }
        }
    };

    const startAutoStartRun = (
        evt: any,
        ctx: any,
        epoch: number,
        trigger: "startup" | "ws_hub_ready",
    ): Promise<void> => {
        const run = (async () => {
            if (epoch !== autoStartEpoch || active || activation || extra.stoppedByUser === true) return;
            if (!shouldAutoStartComs(evt, ctx)) return;
            const cwd = ctx?.cwd || process.cwd();
            // `coms-p2p.ts` registers `--project` with default `"default"`, which `pi.getFlag("project")`
            // returns even when `--project` was omitted on CLI. Only honor `"default"` if explicitly passed.
            const rawFlagProject = pi.getFlag("project");
            const trimmedFlagProject = typeof rawFlagProject === "string" ? rawFlagProject.trim() : "";
            const explicitProject =
                trimmedFlagProject && (trimmedFlagProject !== "default" || hasExplicitCliProjectFlag())
                    ? trimmedFlagProject
                    : "";
            const project = explicitProject || cwd.replace(/^[\\/]+/, "").replace(/[\\/]+/g, "__");
            if (!project) {
                log.debug("coms_auto_start_skipped", { reason: "root_cwd", cwd });
                persistCurrentState();
                return;
            }
            if (trigger === "startup") {
                const waitMs = options.autoStartWsWaitMs ?? 2_000;
                if (waitMs > 0) {
                    await waitForConnectedWsHubClient(ctx, waitMs);
                }
            }
            if (epoch !== autoStartEpoch || active || activation || extra.stoppedByUser === true) return;
            const { flagParts: optionalCliFlags, directOverrides: optionalOverrides } = collectCliFlagParts({
                includeCname: false,
                includeProject: false,
            });
            const registry = getRegistry(cwd);
            const wsHttpOpts = resolveComsWsHubOpts(cwd);
            const lockRes = await acquireAutoStartProjectLock(
                project,
                {
                    ...wsHttpOpts,
                    getWsHubClient: () => getConnectedWsHubClient(ctx),
                },
                options.autoStartLockTimeoutMs,
            );
            if (!lockRes.ok) {
                if (lockRes.reason === "auth_rejected") {
                    log.error("coms_auto_start_lock_auth_rejected", {
                        project,
                        cwd,
                        reason: lockRes.reason,
                        trigger,
                    });
                } else {
                    log.warn("coms_auto_start_lock_unavailable", {
                        project,
                        cwd,
                        reason: lockRes.reason,
                        trigger,
                    });
                }
                if (
                    (lockRes.reason === "hub_unavailable" || lockRes.reason === "auth_rejected") &&
                    epoch === autoStartEpoch &&
                    !active &&
                    extra.stoppedByUser !== true
                ) {
                    armDeferredAutoStart(evt, ctx, epoch);
                }
                persistCurrentState();
                return;
            }
            let started = false;
            let hubUnavailableFailure = false;
            const triedNames = new Set<string>();
            const baseName = deriveAutoStartBaseName(cwd);
            const abortIfSuperseded = async (result: { ok: boolean }): Promise<boolean> => {
                if (epoch === autoStartEpoch && extra.stoppedByUser !== true) return false;
                if (result.ok) {
                    try {
                        await runtime.stop({ reason: "stale_auto_start" });
                    } catch (err) {
                        log.warn("coms_auto_start_stale_stop_failed", {
                            error: err instanceof Error ? err.message : String(err),
                        });
                    }
                    active = false;
                    syncComsActive(false, ctx);
                    syncComsActiveTools(pi, gatedTools, false);
                    persistCurrentState();
                }
                return true;
            };
            try {
                if (epoch !== autoStartEpoch || active || extra.stoppedByUser === true) return;
                const explicitCname = pi.getFlag("cname");
                if (typeof explicitCname === "string" && explicitCname.trim()) {
                    const cname = explicitCname.trim();
                    const flagParts = ["--cname", cname, "--project", project, ...optionalCliFlags];
                    const result = await activateComs(flagParts, ctx, "auto", optionalOverrides);
                    if (await abortIfSuperseded(result)) return;
                    if (result.ok) {
                        started = true;
                        log.info("coms_auto_started", { name: cname, project, reason: evt?.reason, trigger });
                    } else {
                        if (
                            result.message.includes("pi-ws-server is not running") ||
                            result.message.includes("rejected bearer token")
                        ) {
                            hubUnavailableFailure = true;
                        }
                        log.warn("coms_auto_start_failed", { name: cname, project, message: result.message, trigger });
                    }
                } else {
                    const selfSessionId = options.sessionId ?? (globalThis as any).__piConfigSessionId;
                    for (let attempt = 0; attempt < MAX_AUTO_START_COLLISION_RETRIES; attempt++) {
                        if (epoch !== autoStartEpoch || active || extra.stoppedByUser === true) break;
                        const activeHub = getConnectedWsHubClient(ctx);
                        let liveEntries: Array<RegistryEntry & { project: string }> | null = null;
                        if (activeHub?.isConnected()) {
                            try {
                                const res = await activeHub.rpc<{ peers?: any[] }>("coms", "peers", { project });
                                if (res && Array.isArray(res.peers)) {
                                    liveEntries = res.peers
                                        .filter((p) => p && typeof p.coms_session_id === "string" && typeof p.name === "string")
                                        .map((p) => ({
                                            ...p,
                                            project: typeof p.project === "string" ? p.project : project,
                                        }));
                                }
                            } catch { /* fall back to HTTP */ }
                        }
                        if (liveEntries === null) {
                            liveEntries = await registry.fetchLiveEntries({
                                project,
                                ...wsHttpOpts,
                            });
                        }
                        const candidate = await resolveAutoStartName(
                            registry,
                            project,
                            baseName,
                            typeof selfSessionId === "string" && selfSessionId ? selfSessionId : undefined,
                            triedNames,
                            undefined,
                            liveEntries,
                        );
                        if (!candidate) {
                            log.warn("coms_auto_start_capacity_reached", {
                                baseName,
                                project,
                                maxAttempts: MAX_AUTO_START_NAME_ATTEMPTS,
                            });
                            break;
                        }
                        const flagParts = ["--cname", candidate, "--project", project, ...optionalCliFlags];
                        const result = await activateComs(flagParts, ctx, "auto", optionalOverrides);
                        if (await abortIfSuperseded(result)) break;
                        if (result.ok) {
                            started = true;
                            log.info("coms_auto_started", { name: candidate, project, reason: evt?.reason, trigger });
                            break;
                        }
                        if (result.message.includes("already taken by a live peer")) {
                            triedNames.add(candidate);
                            log.debug("coms_auto_start_name_collision_retry", { candidate, project, attempt: attempt + 1 });
                            continue;
                        }
                        if (
                            result.message.includes("pi-ws-server is not running") ||
                            result.message.includes("rejected bearer token")
                        ) {
                            hubUnavailableFailure = true;
                        }
                        log.warn("coms_auto_start_failed", { name: candidate, project, message: result.message, trigger });
                        break;
                    }
                }
            } finally {
                await lockRes.release();
            }
            if (started) {
                clearDeferredAutoStart();
            } else {
                if (triedNames.size >= MAX_AUTO_START_COLLISION_RETRIES) {
                    log.warn("coms_auto_start_exhausted", { baseName, project, attempts: triedNames.size });
                }
                if (hubUnavailableFailure && epoch === autoStartEpoch && !active && extra.stoppedByUser !== true) {
                    armDeferredAutoStart(evt, ctx, epoch);
                }
                persistCurrentState();
            }
        })();
        autoStartInFlight = run;
        autoStartInFlightEpoch = epoch;
        void run.finally(() => {
            if (autoStartInFlight === run) {
                autoStartInFlight = null;
                autoStartInFlightEpoch = null;
            }
        });
        return run;
    };

    const runAutoStartForSession = (
        evt: any,
        ctx: any,
        epoch: number,
        trigger: "startup" | "ws_hub_ready",
    ): Promise<void> => {
        if (autoStartInFlight) {
            if (autoStartInFlightEpoch === epoch) return autoStartInFlight;
            const prior = autoStartInFlight;
            const queued = prior
                .catch(() => {})
                .then(() => {
                    if (epoch !== autoStartEpoch) return;
                    return startAutoStartRun(evt, ctx, epoch, trigger);
                });
            autoStartInFlight = queued;
            autoStartInFlightEpoch = epoch;
            void queued.finally(() => {
                if (autoStartInFlight === queued) {
                    autoStartInFlight = null;
                    autoStartInFlightEpoch = null;
                }
            });
            return queued;
        }
        return startAutoStartRun(evt, ctx, epoch, trigger);
    };

    // Single session_start handler: awaits prior shutdown teardown, prunes stale registry entries,
    // handles reload reactivation (honoring explicit coms_stop and coms_auto_start=false), resets
    // state on fresh startup/new/resume/fork, and supports both `pi --coms` and `coms_auto_start`.
    pi.on("session_start", async (evt: any, ctx: any) => {
        selfReloadQueuedForTurn = false;
        const startEpoch = ++widgetShortcutEpoch;
        const currentAutoStartEpoch = ++autoStartEpoch;
        clearDeferredAutoStart();
        while (pendingShutdown) {
            try { await pendingShutdown; } catch { /* already logged */ }
        }
        if (widgetShortcutEpoch === startEpoch) {
            setWidgetShortcutActive("widget_coms_shortcut", true, onComsWidgetShortcut);
        }
        if (activation) {
            try { await activation; } catch { /* already logged */ }
        }
        liveCtx = ctx;
        peerSlotWaitlist.clear();
        ensurePidashRegistration();
        ensureSettingsChangedRegistration();

        if (evt?.reason !== "reload" && ctx?.mode === "tui") {
            maybePrewarmPodmanPeerImage(ctx?.cwd || process.cwd(), ctx);
        }

        if (evt?.reason === "reload") {
            const lastState = readLastPersistedComsState(ctx);
            const wasActive = lastState?.active === true;
            const savedFlags = lastState?.flags || {};
            const savedExtra = lastState?.extra || {};
            if (wasActive) {
                const savedOrigin: ComsActivationOrigin =
                    savedExtra?.origin === "tool" || savedExtra?.origin === "cli" || savedExtra?.origin === "auto"
                        ? savedExtra.origin
                        : "slash";
                const savedSessionId =
                    typeof savedExtra?.comsSessionId === "string" && savedExtra.comsSessionId
                        ? savedExtra.comsSessionId
                        : undefined;
                if (savedOrigin === "auto") {
                    const cwd = ctx?.cwd || process.cwd();
                    let autoEnabled = false;
                    try {
                        autoEnabled = getSetting(cwd, "coms_auto_start") === true;
                    } catch (err: unknown) {
                        log.warn("coms_auto_start_setting_read_failed", {
                            cwd,
                            error: err instanceof Error ? err.message : String(err),
                        });
                    }
                    if (!autoEnabled) {
                        active = false;
                        flagValues = new Map();
                        extra = {};
                        syncComsActive(false, ctx);
                        syncComsActiveTools(pi, gatedTools, false);
                        persistCurrentState();
                        const reloadProject = typeof savedFlags.project === "string" && savedFlags.project ? savedFlags.project : ownProject();
                        const reloadSessionId = savedSessionId ?? options.sessionId ?? (globalThis as any).__piConfigSessionId;
                        try {
                            await runtime.stop({
                                reason: "setting_disabled_on_reload",
                                project: reloadProject,
                                ...(typeof reloadSessionId === "string" && reloadSessionId ? { sessionId: reloadSessionId } : {}),
                            });
                        } catch { /* best-effort */ }
                        log.debug("coms_auto_start_skipped", { reason: "setting_disabled_on_reload", cwd });
                        return;
                    }
                }
                flagValues = new Map(Object.entries(savedFlags));
                extra = savedExtra;
                try {
                    const self = await runtime.start(ctx, {
                        flags: mapToFlagOverrides(flagValues),
                        origin: savedOrigin,
                        ...(savedSessionId ? { sessionId: savedSessionId } : {}),
                        reload: true,
                    });
                    if (!activationVerified(self, process.platform, existsSync)) {
                        throw new Error("pi-ws-server peer registration did not complete during reload reactivation");
                    }
                    active = true;
                    if (self?.sessionId && extra.comsSessionId !== self.sessionId) {
                        extra = { ...extra, comsSessionId: self.sessionId };
                        persistCurrentState();
                    }
                    const peerName = String(flagValues.get("cname") ?? self?.name ?? "").trim() || undefined;
                    syncComsActive(true, ctx, peerName);
                    syncComsActiveTools(pi, gatedTools, true);
                } catch (err) {
                    active = false;
                    syncComsActive(false, ctx);
                    syncComsActiveTools(pi, gatedTools, false);
                    persistCurrentState();
                    const reloadProject = typeof savedFlags.project === "string" && savedFlags.project ? savedFlags.project : ownProject();
                    const reloadSessionId = savedSessionId ?? options.sessionId ?? (globalThis as any).__piConfigSessionId;
                    try {
                        await runtime.stop({
                            reason: "reload_failed",
                            project: reloadProject,
                            ...(typeof reloadSessionId === "string" && reloadSessionId ? { sessionId: reloadSessionId } : {}),
                        });
                    } catch { /* best-effort */ }
                    const msg = err instanceof Error ? err.message : String(err);
                    const error = err instanceof Error ? err : new Error(msg);
                    log.error("reload reactivation failed", msg, error);
                }
            } else {
                active = false;
                syncComsActive(false, ctx);
                syncComsActiveTools(pi, gatedTools, false);
            }
            return;
        }

        // Ensure any still-active runtime from a prior session (e.g. /new, /resume, /fork without
        // a preceding session_shutdown) finishes tearing down its socket and registry entry before
        // collision-checking the new name.
        if (runtime.isActive()) {
            try {
                await runtime.stop({ reason: typeof evt?.reason === "string" && evt.reason ? evt.reason : "session_switch" });
            } catch (err) {
                log.warn("coms_session_switch_stop_failed", {
                    reason: evt?.reason ?? null,
                    error: err instanceof Error ? err.message : String(err),
                });
            }
        }

        const priorPersisted = evt?.reason === "resume" || evt?.reason === "fork"
            ? readLastPersistedComsState(ctx)
            : null;
        const stoppedByUserInSession =
            priorPersisted?.active === false && priorPersisted?.extra?.stoppedByUser === true;

        active = false;
        flagValues = new Map();
        extra = {};
        syncComsActive(false, ctx);
        syncComsActiveTools(pi, gatedTools, false);

        // `pi --coms …`: a headless peer boots itself, no slash command and no terminal.
        if (pi.getFlag("coms") === true) {
            const { flagParts, directOverrides } = collectCliFlagParts({
                includeCname: true,
                includeProject: true,
                includeEnvPurpose: true,
            });
            log.info("coms autostart from --coms", {
                args: flagParts.join(" "),
                hasPurpose: Boolean(directOverrides.purpose),
            });
            const result = await activateComs(flagParts, ctx, "cli", directOverrides);
            if (!result.ok) {
                persistCurrentState();
                log.warn("coms_autostart_failed", { message: result.message });
            }
            return;
        }

        if (stoppedByUserInSession) {
            extra = { stoppedByUser: true };
            persistCurrentState();
            log.debug("coms_auto_start_skipped", { reason: "user_stopped", evtReason: evt?.reason });
            return;
        }

        if (shouldAutoStartComs(evt, ctx)) {
            await runAutoStartForSession(evt, ctx, currentAutoStartEpoch, "startup");
            return;
        }

        persistCurrentState();
    });

    pi.on("session_shutdown", async (evt: any, ctx: any) => {
        selfReloadQueuedForTurn = false;
        widgetShortcutEpoch++;
        autoStartEpoch++;
        clearDeferredAutoStart();
        setWidgetShortcutActive("widget_coms_shortcut", false, onComsWidgetShortcut);
        const run = (async () => {
            clearPodmanBuildTimers();
            cancelWaitingPeers();
            peerSlotWaitlist.clear();
            if (settingsChangedUnsubscribe) {
                try { settingsChangedUnsubscribe(); } catch { /* ignore */ }
                settingsChangedUnsubscribe = null;
            }
            if (pidashUnsubscribe) {
                try { pidashUnsubscribe(); } catch { /* ignore */ }
                pidashUnsubscribe = null;
            }
            const shutdownKey = ctx ? resolveBridgeSessionKey(ctx) : activeSessionKey;
            try {
                await runtime.stop({ reason: evt?.reason });
            } catch (err) {
                log.warn("coms_shutdown_failed", { error: err instanceof Error ? err.message : String(err) });
            } finally {
                if (activeSessionKey) setComsActive(false, activeSessionKey);
                if (shutdownKey && shutdownKey !== activeSessionKey) setComsActive(false, shutdownKey);
                activeSessionKey = undefined;
            }
            // Keep persisted session state intact so `/reload` sees `active: true` and reactivates.
            active = false;
            revivingPeers.clear();
            cachedHistoryReader = null;
        })();
        const tracked = run.finally(() => {
            if (pendingShutdown === tracked) pendingShutdown = null;
        });
        pendingShutdown = tracked;
        await tracked;
    });

    pi.on("agent_end", () => {
        if (selfReloadQueuedForTurn) {
            selfReloadQueuedForTurn = false;
            log.debug("coms_self_reload_turn_guard_cleared", { reason: "agent_end" });
        }
    });

    pi.on("tool_call", (event: any) => {
        if (!selfReloadQueuedForTurn) return;
        const toolName =
            typeof event?.toolName === "string"
                ? event.toolName
                : typeof event?.name === "string"
                  ? event.name
                  : "unknown";
        log.info("coms_self_reload_tool_call_blocked", { toolName });
        return {
            block: true,
            reason:
                "⛔ Self-reload is queued for this session and waiting for your turn to end. Do NOT run more tools on the stale runtime — end your turn now so the reload executes immediately (you will be resumed automatically on the reloaded runtime).",
        };
    });

    // Activation flag: `pi --coms --cname x --project y` starts the peer at session start, so a
    // spawned pi can be given its identity without a human typing /coms start into a terminal.
    try {
        pi.registerFlag("coms", {
            description: "Start coms P2P automatically at session start (use --cname/--project for identity)",
            type: "boolean",
            default: false,
        });
    } catch (e: unknown) {
        log.warn("registering --coms flag failed", e instanceof Error ? e.message : String(e));
    }

    /** Activate coms for THIS session — the one path used by `/coms start`, `pi --coms …` and the
     *  `coms_start` tool. A tool is how an already-open session (or an agent) enables coms without a
     *  slash command and without spawning a new pi. */
    const activateComs = async (
        flagParts: string[],
        ctx: any,
        entry: ComsActivationOrigin = "slash",
        directOverrides?: Partial<ComsPeerFlagOverrides>,
    ): Promise<{ ok: boolean; message: string }> => {
        if (activation) {
            log.debug("coms_activation_joined", { entry });
            return activation;
        }
        activation = runActivation(flagParts, ctx, entry, directOverrides);
        try {
            return await activation;
        } finally {
            activation = null;
        }
    };

    const runActivation = async (
        flagParts: string[],
        ctx: any,
        entry: ComsActivationOrigin,
        directOverrides?: Partial<ComsPeerFlagOverrides>,
    ): Promise<{ ok: boolean; message: string }> => {
        const activationAutoStartEpoch = autoStartEpoch;
        // Captured before the stale-claim branch can clear it: only a reload keeps the restored flags.
        const restoredFromReload = active === true;
        if (active) {
            const claim = planActiveClaim(runtime.getSelf(), process.platform, existsSync, log);
            if (claim.action === "reuse") return { ok: true, message: claim.message };
            // Stale claim: drop it and fall through to a real start rather than making the caller
            // run `/coms stop` first.
            log.info("coms_active_claim_cleared", {});
            try {
                await runtime.stop({ reason: "stale_claim" });
            } catch (error: unknown) {
                log.warn("coms_stale_claim_shutdown_threw", { error: error instanceof Error ? error.message : String(error) });
            }
            active = false;
            syncComsActive(false, ctx);
            syncComsActiveTools(pi, gatedTools, false);
            persistCurrentState();
        }
        // A retry after a reload may carry no flags, so restored values are kept — but ONLY for the
        // reload case. After an explicit /coms stop, carrying them over would resurrect the old
        // identity (and an --explicit opt-out) that the user just dropped.
        flagValues = restoredFromReload ? new Map(flagValues) : new Map();
        parseFlags(flagParts, flagValues);
        if (typeof directOverrides?.purpose === "string" && directOverrides.purpose) {
            flagValues.set("purpose", directOverrides.purpose);
        }
        if (flagValues.has("name")) {
            return { ok: false, message: "📡 coms: use --cname instead of --name" };
        }
        if (!flagValues.has("project")) {
            const cwd = ctx?.cwd || "";
            const proj = cwd.replace(/^[\\/]+/, "").replace(/[\\/]+/g, "__");
            if (!proj) return { ok: false, message: "📡 coms: cannot start from /. Run from a project directory." };
            flagValues.set("project", proj);
        }
        try {
            const self = await runtime.start(ctx, {
                flags: mapToFlagOverrides(flagValues),
                origin: entry,
            });
            if (extra.stoppedByUser === true && autoStartEpoch !== activationAutoStartEpoch) {
                try {
                    await runtime.stop({ reason: "stop" });
                } catch (err) {
                    log.warn("coms_stop_during_activation_failed", {
                        error: err instanceof Error ? err.message : String(err),
                    });
                }
                active = false;
                syncComsActive(false, ctx);
                syncComsActiveTools(pi, gatedTools, false);
                persistCurrentState();
                return { ok: false, message: "📡 coms start canceled — coms was stopped" };
            }
            if (!activationVerified(self, process.platform, existsSync)) {
                log.error("coms_activation_unverified", { name: self?.name ?? null, endpoint: self?.endpoint ?? null });
                syncComsActive(false, ctx);
                return { ok: false, message: "📡 coms start failed: pi-ws-server peer registration did not complete (see ~/.pi/logs/coms)." };
            }
            active = true;
            clearDeferredAutoStart();
            const { stoppedByUser: _cleared, ...restExtra } = extra;
            extra = { ...restExtra, origin: entry, ...(self?.sessionId ? { comsSessionId: self.sessionId } : {}) };
            const peerName = String(flagValues.get("cname") ?? self?.name ?? "").trim() || undefined;
            syncComsActive(true, ctx, peerName);
            syncComsActiveTools(pi, gatedTools, true);
            persistCurrentState();
            const name = peerName ?? "peer";
            const project = String(flagValues.get("project"));
            log.info("coms activated", { name, project, via: "tool-or-command" });
            return { ok: true, message: `📡 coms active — you are "${name}" on project "${project}". Peers: use coms_peers.` };
        } catch (err: unknown) {
            syncComsActive(false, ctx);
            const msg = err instanceof Error ? err.message : String(err);
            log.error("coms activation failed", msg, err instanceof Error ? err : new Error(msg));
            return { ok: false, message: `📡 coms start failed: ${msg}` };
        }
    };

    /** #1077: the user's own message to a peer. The command layer is the only place allowed to
     *  claim origin "user", so this calls `runtime.sendAsUser()` directly — never `coms_send`,
     *  whose input an agent controls. */
    const tellPeer = async (
        target: string,
        prompt: string,
        project?: string,
        expectedEndpoint?: string,
    ): Promise<{ ok: true } | { ok: false; reason: string; code: string }> => {
        if (!runtime.isActive()) {
            log.warn("coms_tell_unavailable", { target });
            return { ok: false, code: "coms-inactive", reason: "coms is not active — activate with coms_start first." };
        }
        try {
            const result = await runtime.sendAsUser({
                target,
                prompt,
                project,
                ...(expectedEndpoint ? { expectedEndpoint } : {}),
            });
            log.info("coms_tell", { target, project: project ?? null, ok: result.ok });
            if (result.ok) return { ok: true };
            return { ok: false, code: "send-failed", reason: result.message };
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            log.error("coms_tell_threw", { target, project: project ?? null, error: message });
            return { ok: false, code: "threw", reason: message };
        }
    };

    const readConfiguredSandbox = (cwd: string): "off" | "podman" => {
        try {
            return String(readSettingFn(cwd, "coms_peer_sandbox") || "off") === "podman" ? "podman" : "off";
        } catch (err: unknown) {
            const envVal = (process.env.PI_COMS_PEER_SANDBOX || "").trim().toLowerCase();
            log.warn("coms_sandbox_setting_read_failed", {
                cwd,
                error: err instanceof Error ? err.message : String(err),
                envFallback: envVal === "podman" ? "podman" : "off",
            });
            return envVal === "podman" ? "podman" : "off";
        }
    };

    const revivePeer = async (row: RegistryRow): Promise<RevivePeerOutcome> => {
        const key = `${row.project}::${row.name}`;
        const now = Date.now();
        const liveAll = (await fetchHubRows()) ?? cachedHubRows;
        if (liveAll.some((live) => live.project === row.project && live.name === row.name)) {
            revivingPeers.delete(key);
            return { ok: false, reason: `Peer "${row.name}" is already running.` };
        }
        const claim = revivingPeers.get(key);
        if (claim !== undefined && now - claim.claimedAt < REVIVE_CLAIM_TTL_MS) {
            log.debug("coms_peer_revive_already_claimed", { name: row.name, project: row.project });
            return { ok: false, reason: `Peer "${row.name}" is already reviving.` };
        }
        const records = readSupervisionRecords();
        // Check whether a live supervisor record without exit already owns this project::name.
        const existingLiveRec = records.find((rec) => {
            if (rec?.cname !== row.name || (rec?.project ?? "default") !== row.project) return false;
            if (rec.stoppedAt || rec.exitedAt || rec.failedAt) return false;
            return isSupervisorProcess(rec.pid ?? 0);
        });
        if (existingLiveRec) {
            return { ok: false, reason: `Supervisor for "${row.name}" is already starting (pid ${existingLiveRec.pid}).` };
        }
        // Preserve previously requested provider/model across peer revival (#1770).
        const latestRec = records
            .filter((rec) => rec?.cname === row.name && (rec?.project ?? "default") === row.project)
            .sort((a, b) => {
                const tsA = Date.parse(a?.exitedAt ?? a?.stoppedAt ?? a?.failedAt ?? a?.startedAt ?? "") || 0;
                const tsB = Date.parse(b?.exitedAt ?? b?.stoppedAt ?? b?.failedAt ?? b?.startedAt ?? "") || 0;
                return tsB - tsA;
            })[0];
        const reviveProvider =
            (typeof row.requestedProvider === "string" && row.requestedProvider.trim() ? row.requestedProvider.trim() : undefined)
            ?? (typeof row.provider === "string" && row.provider.trim() ? row.provider.trim() : undefined)
            ?? (typeof latestRec?.provider === "string" && latestRec.provider.trim() ? latestRec.provider.trim() : undefined);
        const reviveModel =
            (typeof row.requestedModel === "string" && row.requestedModel.trim() ? row.requestedModel.trim() : undefined)
            ?? (typeof row.model === "string" && row.model.trim() ? row.model.trim() : undefined)
            ?? (typeof latestRec?.model === "string" && latestRec.model.trim() ? latestRec.model.trim() : undefined);

        const reviveCwd = row.cwd || liveCtx?.cwd || process.cwd();
        if (Boolean(reviveProvider) !== Boolean(reviveModel)) {
            const reason = "coms peer revive: incomplete saved model override (provider and model must both be set); re-spawn the peer with an explicit model.";
            log.error("coms_peer_revive_invalid_model", { name: row.name, project: row.project, provider: reviveProvider ?? null, model: reviveModel ?? null, reason });
            return { ok: false, reason };
        }

        // Verify saved provider/model is still available/authenticated when liveCtx.modelRegistry exists (#1770).
        if (reviveProvider && reviveModel && liveCtx?.modelRegistry) {
            const registry = liveCtx.modelRegistry as PeerModelRegistryLike;
            let pool: Array<{ provider?: string; id?: string }> = [];
            let hasPoolSource = false;
            try {
                if (typeof registry.getAvailable === "function") {
                    hasPoolSource = true;
                    pool = registry.getAvailable() ?? [];
                } else if (typeof registry.getAll === "function") {
                    hasPoolSource = true;
                    pool = registry.getAll() ?? [];
                }
            } catch (err: unknown) {
                const errMsg = err instanceof Error ? err.message : String(err);
                log.error("coms_peer_revive_invalid_model", { name: row.name, project: row.project, provider: reviveProvider, model: reviveModel, error: errMsg });
                return { ok: false, reason: `coms peer revive: failed to query model registry (${errMsg}).` };
            }
            const usable = hasPoolSource
                ? pool.some((m) => String(m?.provider ?? "").trim() === reviveProvider && String(m?.id ?? "").trim() === reviveModel)
                : Boolean(registry.find?.(reviveProvider, reviveModel));
            if (!usable) {
                const reason = `coms peer revive: saved model "${reviveProvider}/${reviveModel}" is unknown or unavailable (credentials may have been removed).`;
                log.error("coms_peer_revive_invalid_model", { name: row.name, project: row.project, provider: reviveProvider, model: reviveModel, reason });
                return { ok: false, reason };
            }
        }

        const launchToken = Symbol(`revive:${key}`);
        revivingPeers.set(key, { claimedAt: now, token: launchToken });
        const releaseOwnClaim = () => {
            if (revivingPeers.get(key)?.token === launchToken) {
                revivingPeers.delete(key);
            }
        };
        const reviveMachine =
            row.remote === true && typeof row.machine === "string" && row.machine.trim()
                ? row.machine.trim()
                : "local";
        const res = await spawnSupervisedPeer({
            cname: row.name,
            purpose: row.purpose,
            project: row.project,
            cwd: reviveCwd,
            session: row.piSessionId ?? undefined,
            provider: reviveProvider,
            model: reviveModel,
            machine: reviveMachine,
            wakeOnJoin: false,
            onSpawnFailure: releaseOwnClaim,
        });
        if (!res.ok) {
            releaseOwnClaim();
            return { ok: false, reason: res.message };
        }
        if (res.building) {
            releaseOwnClaim();
            return { ok: false, reason: res.message };
        }
        return {
            ok: true,
            pid: res.pid,
            message: `Reviving "${row.name}" (pid ${res.pid ?? "?"})${row.piSessionId ? " · session resumed" : ""} — registers in ~20-30s`,
        };
    };

    /** Machines of the remote hub, which decides which exist and are enabled. */
    let hubMachines: RemoteMachineRecord[] | null = null;

    /** SSH and Rex details are different on each machine, so they come from the settings here. */
    const rememberHubMachines = (cwd: string, machines: RedactedRemoteMachineRecord[]): void => {
        if (!getRemoteHubConfig(cwd)) return;
        hubMachines = null;
        const own = readConfiguredRemoteMachines(cwd);
        hubMachines = machines.map((m) => {
            const { identityFile, rexId, rexHostId } = own.find((o) => o.alias === m.alias) ?? {};
            return { ...m, tokenHash: "", identityFile, rexId, rexHostId };
        });
    };

    const refreshHubMachines = async (cwd: string): Promise<void> => {
        const client = getRemoteHubConfig(cwd) ? runtime.getWsHubClient() : null;
        if (!client?.isConnected()) return;
        try {
            const res = await client.rpc<{ machines?: RedactedRemoteMachineRecord[] }>("machines", "list", {});
            if (Array.isArray(res?.machines)) rememberHubMachines(cwd, res.machines);
        } catch (err) {
            log.warn("hub_machines_refresh_failed", { error: err instanceof Error ? err.message : String(err) });
        }
    };

    /** The machines belong to the remote hub: without it, a change here would be lost. */
    const noRemoteHub = () => ({ ok: false as const, error: `The remote hub did not make the change — ${hubHint()}` });

    const readConfiguredRemoteMachines = (cwdOverride?: string): RemoteMachineRecord[] => {
        const cwd = cwdOverride || liveCtx?.cwd || process.cwd();
        if (hubMachines && getRemoteHubConfig(cwd)) return hubMachines;
        try {
            const raw = readSettingFn(cwd, "remote_machines");
            const normalized = normalizeRemoteMachinesList(raw, { mode: "lenient" });
            return normalized.ok ? normalized.value : [];
        } catch {
            return [];
        }
    };

    const comsCmdHandler = async (_args: string, ctx: any) => {
        log.debug("coms_command_open", { hasUI: !!ctx?.hasUI, browser: isBrowserDispatch(ctx), active });
        const initialHubRows = await fetchHubRows();
        if (!hasInteractiveTui(ctx) || isBrowserDispatch(ctx)) {
            try { ctx?.ui?.notify?.(listPeers({ project: ownProject() }, initialHubRows), "info"); } catch {}
            return;
        }
        await openComsPeersOverlay(ctx, {
            listPeers: (scope) =>
                filterRegistry(attachCreatedBy(cachedHubRows), {
                    project: scope === "all" ? undefined : ownProject(),
                }),
            listStoppedPeers: (scope) => {
                const liveAll = cachedHubRows;
                const records = readSupervisionRecords();
                return listStoppedSupervisedPeers(records, liveAll, {
                    project: scope === "all" ? undefined : ownProject(),
                });
            },
            listMachines: () => readConfiguredRemoteMachines(ctx?.cwd),
            revivePeer,
            listActivityEvents: (scope) => {
                const allLive = attachCreatedBy(cachedHubRows);
                const allRecords = readSupervisionRecords();
                const allStopped = listStoppedSupervisedPeers(allRecords, allLive);
                const project = scope === "all" ? undefined : ownProject();
                const livePeers = filterRegistry(allLive, { project });
                const stoppedPeers = listStoppedSupervisedPeers(allRecords, allLive, { project });
                const historyRecords = getTailHistoryReader().readRecent(200, project);
                return collectComsActivityEvents({
                    historyRecords,
                    livePeers,
                    stoppedPeers,
                    allKnownPeers: [...allLive, ...allStopped],
                    projectFilter: project ?? null,
                });
            },
            // #1083: the drilldown asks the PEER for its own state via pi-ws-server.
            describePeer: (row) => requestDescribe(row.endpoint, { wsHubClient: runtime.getWsHubClient() }),
            killPeer: (row) => {
                const res = executeKillPlan({ name: row.name, project: row.project }, cachedHubRows, []);
                if (res.killedEntries.length > 0) {
                    void revokePeerWsTokens(res.killedEntries, {
                        wsHubUrl: options.wsHubUrl,
                        wsHubToken: options.wsHubToken,
                    });
                }
                cachedHubRows = cachedHubRows.filter((r) => !(r.name === row.name && r.project === row.project));
                void fetchHubRows();
                return res.text;
            },
            killAll: (scope) => {
                const resolved = resolveKillScope(
                    { all: true, project: scope === "all" ? "*" : ownProject() },
                    ownProject(),
                    log,
                );
                if (resolved.refused) return resolved.refused;
                const res = executeKillPlan(resolved, cachedHubRows, []);
                if (res.killedEntries.length > 0) {
                    void revokePeerWsTokens(res.killedEntries, {
                        wsHubUrl: options.wsHubUrl,
                        wsHubToken: options.wsHubToken,
                    });
                }
                // Run async orphan discovery in background so the interactive TUI overlay never blocks on Podman (#1921).
                const alreadyKilledKeys = new Set(res.killedEntries.map((e) => `${e.project}::${e.name}`));
                void killPeersAsync(resolved, [], alreadyKilledKeys).then((orphanRes) => {
                    if (orphanRes.killedEntries.length > 0) {
                        return revokePeerWsTokens(orphanRes.killedEntries, {
                            wsHubUrl: options.wsHubUrl,
                            wsHubToken: options.wsHubToken,
                        });
                    }
                    return 0;
                }).catch(() => {});
                if (resolved.project === "*") cachedHubRows = [];
                else if (resolved.project) cachedHubRows = cachedHubRows.filter((r) => r.project !== resolved.project);
                void fetchHubRows();
                return res.text;
            },
            tellPeer: (request) => tellPeer(request.target, request.prompt, request.project, request.expectedEndpoint),
            openQueue: () => runtime.openQueueOverlay("", ctx),
        });
    };

    pi.registerCommand("coms", {
        description: "Open the coms peers TUI overlay (r revive, 1/2 activity log, f scope, q queue, m message, x/X kill)",
        handler: comsCmdHandler,
    });

    const buildComsMachinesReadDeps = (cwd: string) => {
        const getHub = () => {
            const client = runtime.getWsHubClient();
            return client?.isConnected() ? client : null;
        };

        const listMachines = async (): Promise<RemoteMachineView[]> => {
            const hub = getHub();
            if (hub) {
                try {
                    const res = await hub.rpc<{ machines?: RemoteMachineView[] }>("machines", "list", {});
                    if (Array.isArray(res?.machines)) {
                        rememberHubMachines(cwd, res.machines);
                        return res.machines;
                    }
                } catch { /* fallback to local global settings */ }
            }
            clearSettingsCache();
            const configured = readConfiguredRemoteMachines(cwd);
            const liveRows = (await fetchHubRows("*")) ?? cachedHubRows;
            const counts = new Map<string, number>();
            for (const row of liveRows) {
                if (row.remote === true && row.machine) {
                    counts.set(row.machine, (counts.get(row.machine) ?? 0) + 1);
                }
            }
            const persistedImgStatuses = readRemoteMachineImageStatuses();
            const baseImage = String(getSetting(cwd, "coms_peer_sandbox_base_image") || "").trim() || undefined;
            const localTargetTag = configured.length > 0
                ? (tryResolveTargetPeerImageSync({ ...(baseImage ? { baseImage } : {}), minVersion: MIN_PI_VERSION })?.tag ?? null)
                : null;
            return configured.map((m) => ({
                ...redactRemoteMachine(m, { remoteCaller: false }),
                activePeers: counts.get(m.alias) ?? 0,
                imageStatus: buildRemoteMachineImageStatusView(m.alias, localTargetTag, persistedImgStatuses, {
                    remoteCaller: false,
                }),
            }));
        };

        const resolveLocalHubWsUrl = (): string | null => {
            const hubBind = String(getSetting(cwd, "pi_ws_bind") || "127.0.0.1");
            const hubPort = Number(getSetting(cwd, "pi_ws_port")) || 19192;
            const target = resolveHubProbeUrlForRemote({ bind: hubBind, port: hubPort, remoteUrl: getRemoteHubConfig(cwd)?.url });
            return target.ok ? target.wsUrl : null;
        };

        const provisionLocally = async (machine: RemoteMachineRecord): Promise<ProvisionRemoteHubConfigResult> => {
            const hubBind = String(getSetting(cwd, "pi_ws_bind") || "127.0.0.1");
            const hubPort = Number(getSetting(cwd, "pi_ws_port")) || 19192;
            const target = resolveHubProbeUrlForRemote({ bind: hubBind, port: hubPort, remoteUrl: getRemoteHubConfig(cwd)?.url });
            if (!target.ok) return { ok: false, error: target.error };
            const hubToken = ensurePiWsHubToken(cwd);
            return await provisionRemoteHubConfigViaRex(machine, target.wsUrl, hubToken, { logger: log });
        };

        const getHubToken = async (): Promise<string> => {
            const hub = getHub();
            if (hub) {
                try {
                    const res = await hub.rpc<{ hubToken?: string }>("machines", "list", {});
                    if (typeof res?.hubToken === "string" && res.hubToken.trim()) return res.hubToken.trim();
                } catch { /* fallback to local global settings */ }
            }
            return ensurePiWsHubToken(cwd);
        };

        const getHubWsUrl = async (): Promise<string | null> => {
            const hub = getHub();
            if (hub) {
                try {
                    const res = await hub.rpc<{ hubWsUrl?: string | null }>("machines", "list", {});
                    if (typeof res?.hubWsUrl === "string" && res.hubWsUrl.trim()) return res.hubWsUrl.trim();
                } catch { /* fallback to local global settings */ }
            }
            return resolveLocalHubWsUrl();
        };

        const getPodmanTargetImage = async (): Promise<string | null> => {
            const hub = getHub();
            if (hub) {
                try {
                    const res = await hub.rpc<{ podmanTargetImage?: string | null }>("machines", "list", {});
                    if (typeof res?.podmanTargetImage === "string" && res.podmanTargetImage.trim()) {
                        return res.podmanTargetImage.trim();
                    }
                } catch { /* fallback to local resolution */ }
            }
            const baseImage = String(getSetting(cwd, "coms_peer_sandbox_base_image") || "").trim() || undefined;
            return tryResolveTargetPeerImageSync({ ...(baseImage ? { baseImage } : {}), minVersion: MIN_PI_VERSION })?.tag ?? null;
        };

        const getPoolCapacity = async (): Promise<PeerPoolCapacityBreakdown> => {
            const hub = getHub();
            if (hub) {
                try {
                    const cap = await hub.rpc<PeerPoolCapacityBreakdown>("coms", "capacity", {});
                    if (cap && cap.local && cap.remote && cap.total) {
                        cachedPoolCapacity = cap;
                        return cap;
                    }
                } catch { /* fall through to hub snapshot */ }
            }
            const snap = await fetchHubSnapshot();
            return getHubOrFallbackPoolCapacity(cwd, snap?.poolCapacity ?? null).capacity;
        };

        return {
            getHub,
            listMachines,
            provisionLocally,
            getHubToken,
            getHubWsUrl,
            getPodmanTargetImage,
            getPoolCapacity,
        };
    };

    const buildComsMachinesOverlayDeps = (
        _ctx: any,
        cwd: string,
        tuiProof: SettingsMutationProof,
    ): ComsMachinesOverlayDeps => {
        const {
            getHub,
            listMachines,
            provisionLocally,
            getHubToken,
            getHubWsUrl,
            getPodmanTargetImage,
            getPoolCapacity,
        } = buildComsMachinesReadDeps(cwd);

        return {
            listMachines,
            getPoolCapacity,
            getHubToken,
            getHubWsUrl,
            getPodmanTargetImage,
            discoverRexHosts: async () => {
                const hub = getHub();
                if (hub) {
                    try {
                        const res = await hub.rpc<{
                            ok: boolean;
                            hosts?: any[];
                            importableCount?: number;
                            error?: string;
                        }>("machines", "discover_rex", {}, { timeoutMs: 10_000 });
                        if (res?.ok) {
                            const hosts = Array.isArray(res.hosts) ? res.hosts : [];
                            return {
                                ok: true as const,
                                hosts,
                                importableCount:
                                    typeof res.importableCount === "number"
                                        ? res.importableCount
                                        : hosts.filter((h: any) => h?.importable).length,
                            };
                        }
                        return { ok: false as const, error: res?.error || "Rex host discovery failed" };
                    } catch (err) {
                        return { ok: false as const, error: err instanceof Error ? err.message : String(err) };
                    }
                }
                const disc = await discoverRemoteRexHosts({ logger: log });
                if (!disc.ok) {
                    return { ok: false as const, error: disc.error };
                }
                clearSettingsCache();
                const current = readConfiguredRemoteMachines(cwd);
                const annotated = annotateDiscoveredRexHosts(disc.hosts, current);
                return {
                    ok: true as const,
                    hosts: annotated,
                    importableCount: annotated.filter((h) => h.importable).length,
                };
            },
            importFromRex: async (opts) => {
                const isAuto = opts?.auto === true;
                const hub = getHub();
                if (hub) {
                    try {
                        const res = await hub.rpc<{
                            ok: boolean;
                            imported?: any[];
                            skipped?: any[];
                            poolCapacity?: PeerPoolCapacityBreakdown;
                            error?: string;
                        }>(
                            "machines",
                            "import_rex",
                            {
                                ...(opts?.aliases ? { aliases: opts.aliases } : {}),
                                ...(isAuto ? { auto: true } : {}),
                                ...(opts?.maxPeers !== undefined ? { maxPeers: opts.maxPeers } : {}),
                                ...(opts?.maxPeersByAlias !== undefined ? { maxPeersByAlias: opts.maxPeersByAlias } : {}),
                                _settingsAuth: mintSettingsRpcAuth(tuiProof, {
                                    action: "machines.import_rex",
                                    binding: buildSettingsRpcSessionBinding(hub.getSessionId() ?? ""),
                                    secret: hub.getSettingsSecret?.(),
                                }),
                            },
                            { timeoutMs: isAuto ? 4_000 : 25_000 },
                        );
                        if (res?.ok) {
                            return {
                                ok: true,
                                imported: Array.isArray(res.imported) ? res.imported : [],
                                skipped: Array.isArray(res.skipped) ? res.skipped : [],
                                ...(res.poolCapacity ? { poolCapacity: res.poolCapacity } : {}),
                            };
                        }
                        return { ok: false, error: res?.error || "Rex import failed" };
                    } catch (err) {
                        return { ok: false, error: err instanceof Error ? err.message : String(err) };
                    }
                }
                if (getRemoteHubConfig(cwd)) return noRemoteHub();
                const maxPeersOpts = normalizeRexImportMaxPeersOptions({
                    maxPeers: opts?.maxPeers,
                    maxPeersByAlias: opts?.maxPeersByAlias,
                });
                if (!maxPeersOpts.ok) {
                    return { ok: false, error: maxPeersOpts.error };
                }
                const disc = await discoverRemoteRexHosts({
                    logger: log,
                    ...(isAuto ? { timeoutMs: 4_000 } : {}),
                });
                if (!disc.ok) {
                    return { ok: false, error: disc.error };
                }
                clearSettingsCache();
                const current = readConfiguredRemoteMachines(cwd);
                const dismissed = readDismissedRexHosts();
                const annotated = annotateDiscoveredRexHosts(disc.hosts, current);
                const aliasFilter = opts?.aliases ? new Set(opts.aliases.map((a) => a.trim().toLowerCase())) : null;
                const newlyAdded: RemoteMachineRecord[] = [];
                const importedForClear: Array<{
                    id?: string | null;
                    hostId?: string | null;
                    label?: string | null;
                    alias?: string | null;
                    host?: string | null;
                    port?: number | null;
                }> = [];
                const skipped: Array<{ label: string; alias: string; matchedAlias: string | null; reason: string }> = [];
                const nowIso = new Date().toISOString();
                for (let i = 0; i < annotated.length; i++) {
                    const entry = annotated[i]!;
                    const rawHost = disc.hosts[i]!;
                    if (aliasFilter && !aliasFilter.has(entry.label.toLowerCase()) && !aliasFilter.has(entry.alias.toLowerCase())) {
                        continue;
                    }
                    if (!entry.importable) {
                        skipped.push({
                            label: entry.label,
                            alias: entry.alias,
                            matchedAlias: entry.matchedAlias,
                            reason: entry.reason ?? "already_configured",
                        });
                        continue;
                    }
                    if (
                        isAuto &&
                        isDismissedRexHost(
                            {
                                id: entry.id,
                                hostId: entry.hostId,
                                label: entry.label,
                                alias: entry.alias,
                                host: entry.host,
                                port: entry.port,
                            },
                            dismissed,
                        )
                    ) {
                        skipped.push({ label: entry.label, alias: entry.alias, matchedAlias: null, reason: "dismissed" });
                        continue;
                    }
                    const batchCheck = annotateDiscoveredRexHosts([rawHost], newlyAdded)[0]!;
                    if (!batchCheck.importable) {
                        skipped.push({
                            label: entry.label,
                            alias: entry.alias,
                            matchedAlias: batchCheck.matchedAlias,
                            reason: batchCheck.reason ?? "already_configured",
                        });
                        continue;
                    }
                    const { tokenHash } = mintRemoteMachineToken();
                    const resolvedMaxPeers = resolveRexImportMaxPeers(
                        { alias: entry.alias, label: entry.label },
                        maxPeersOpts.value,
                    );
                    const normalized = normalizeRemoteMachineEntry({
                        alias: entry.alias,
                        host: entry.host,
                        port: entry.port,
                        user: entry.user,
                        backend: "podman",
                        maxPeers: resolvedMaxPeers.maxPeers,
                        enabled: false,
                        tokenHash,
                        createdAt: nowIso,
                        ...(entry.id ? { rexId: entry.id } : {}),
                        ...(entry.hostId ? { rexHostId: entry.hostId } : {}),
                        rexLabel: entry.label,
                        rexImported: true,
                        ...(!isAuto && resolvedMaxPeers.explicit ? { maxPeersConfirmed: true } : {}),
                    });
                    if (!normalized.ok) {
                        skipped.push({ label: entry.label, alias: entry.alias, matchedAlias: null, reason: normalized.error });
                        continue;
                    }
                    newlyAdded.push(normalized.value);
                    importedForClear.push({
                        id: entry.id,
                        hostId: entry.hostId,
                        label: entry.label,
                        alias: entry.alias,
                        host: entry.host,
                        port: entry.port,
                    });
                }
                if (newlyAdded.length > 0) {
                    const saved = mutateSetting(tuiProof, cwd, "global", "remote_machines", [...current, ...newlyAdded]);
                    if (!saved.ok) return { ok: false, error: saved.error };
                    if (!isAuto) {
                        clearDismissedRexHosts(importedForClear, undefined, log);
                    }
                }
                return {
                    ok: true,
                    imported: newlyAdded.map((m) => redactRemoteMachine(m, { remoteCaller: false })),
                    skipped,
                };
            },
            inspectRexPeers: async (alias: string) => {
                const hub = getHub();
                const snap = await fetchHubSnapshot();
                const hubRecords = snap
                    ? snap.supervisionRecords
                    : await fetchWsHubSupervisionRecords({
                          wsHubUrl: options.wsHubUrl,
                          wsHubToken: options.wsHubToken,
                      });
                const livePeerKeys = snap
                    ? new Set<string>(
                          snap.rows
                              .filter((row) => row.remote === true && row.machine === alias)
                              .map((row) => `${row.project}::${row.name}`),
                      )
                    : undefined;
                const markStopped = snap
                    ? async (params: { name: string; project: string; expectedRexBlockId: string }): Promise<boolean> => {
                          const stoppedAt = new Date().toISOString();
                          let ok = false;
                          if (hub) {
                              try {
                                  const res = await hub.rpc<{ ok?: boolean }>(
                                      "coms",
                                      "supervision.mark_stopped",
                                      {
                                          name: params.name,
                                          project: params.project,
                                          stoppedAt,
                                          expectedRexBlockId: params.expectedRexBlockId,
                                      },
                                      { timeoutMs: 3_000 },
                                  );
                                  ok = res?.ok === true;
                              } catch (err) {
                                  log.warn("coms_rex_peer_reconcile_mark_stopped_rpc_failed", {
                                      alias,
                                      name: params.name,
                                      project: params.project,
                                      error: err instanceof Error ? err.message : String(err),
                                  });
                              }
                          }
                          if (!ok) {
                              ok = await markWsHubSupervisionStopped(
                                  {
                                      name: params.name,
                                      project: params.project,
                                      stoppedAt,
                                      expectedRexBlockId: params.expectedRexBlockId,
                                  },
                                  { wsHubUrl: options.wsHubUrl, wsHubToken: options.wsHubToken },
                              );
                          }
                          if (ok) {
                              markCachedSupervisionStopped(
                                  params.name,
                                  params.project,
                                  stoppedAt,
                                  params.expectedRexBlockId,
                              );
                          }
                          return ok;
                      }
                    : undefined;
                return inspectRexPeersForMachine({
                    alias,
                    records: hubRecords ?? [],
                    ...(livePeerKeys !== undefined ? { livePeerKeys } : {}),
                    ...(markStopped ? { markStopped } : {}),
                    ...(hub ? { hubRpc: hub.rpc.bind(hub) } : {}),
                    findMachine: (a) => readConfiguredRemoteMachines(cwd).find((m) => m.alias === a),
                    logger: log,
                });
            },
            addMachine: async (input: AddRemoteMachineInput) => {
                const hub = getHub();
                if (hub) {
                    try {
                        const res = await hub.rpc<{
                            ok: boolean;
                            machine: any;
                            plaintextToken?: string;
                            hubToken?: string;
                            provisioning?: ProvisionRemoteHubConfigResult;
                        }>(
                            "machines",
                            "add",
                            {
                                ...input,
                                _settingsAuth: mintSettingsRpcAuth(tuiProof, {
                                    action: "machines.add",
                                    binding: buildSettingsRpcSessionBinding(hub.getSessionId() ?? ""),
                                    secret: hub.getSettingsSecret?.(),
                                }),
                            },
                            { timeoutMs: 25_000 },
                        );
                        if (res?.ok && res.machine) {
                            return {
                                ok: true,
                                machine: res.machine,
                                plaintextToken: res.plaintextToken,
                                hubToken: res.hubToken,
                                provisioning: res.provisioning,
                            };
                        }
                    } catch (err) {
                        return { ok: false, error: err instanceof Error ? err.message : String(err) };
                    }
                }
                if (getRemoteHubConfig(cwd)) return noRemoteHub();
                const { plaintextToken, tokenHash } = mintRemoteMachineToken();
                const normalized = normalizeRemoteMachineEntry({
                    ...input,
                    enabled: true,
                    tokenHash,
                    createdAt: new Date().toISOString(),
                });
                if (!normalized.ok) return { ok: false, error: normalized.error };
                const rexDisc = await discoverRemoteRexHosts({ logger: log });
                const isStatelessUnsupported =
                    !rexDisc.ok &&
                    /\bnot_supported\b|without a state directory/i.test(`${rexDisc.stderr} ${rexDisc.error}`);
                if (!rexDisc.ok && !rexDisc.isolated && !isStatelessUnsupported) {
                    return {
                        ok: false,
                        error: `Cannot verify whether "${normalized.value.alias}" already exists in Rex because Rex host discovery failed: ${rexDisc.error}. Ensure local rex server is reachable and retry.`,
                    };
                }
                if (rexDisc.ok && rexDisc.hosts.length > 0) {
                    const rexMatch = findMatchingRexRemoteHost(normalized.value, rexDisc.hosts);
                    if (rexMatch) {
                        const rexHost = rexMatch.host;
                        const rexEndpoint = `${rexHost.user}@${rexHost.host}:${rexHost.port}`;
                        const matchDesc =
                            rexMatch.matchedBy === "label"
                                ? `label "${rexHost.label}"`
                                : `endpoint "${rexEndpoint}"`;
                        return {
                            ok: false,
                            error: `Remote machine already exists in Rex (${matchDesc} — Rex host "${rexHost.label}" at ${rexEndpoint}). Use or enable the existing imported Rex machine in Remote Machines (/coms-machines or PiDash Machines) instead of adding a duplicate.`,
                        };
                    }
                }
                clearSettingsCache();
                const current = readConfiguredRemoteMachines(cwd);
                if (current.some((m) => m.alias === normalized.value.alias)) {
                    return { ok: false, error: `Remote machine "${normalized.value.alias}" already exists` };
                }
                const saved = mutateSetting(tuiProof, cwd, "global", "remote_machines", [...current, normalized.value]);
                if (!saved.ok) return { ok: false, error: saved.error };
                const hubToken = ensurePiWsHubToken(cwd);
                const provisioning = await provisionLocally(normalized.value);
                return { ok: true, machine: redactRemoteMachine(normalized.value), plaintextToken, hubToken, provisioning };
            },
            updateMachine: async (input: UpdateRemoteMachineInput) => {
                const hub = getHub();
                if (hub) {
                    try {
                        const res = await hub.rpc<{
                            ok: boolean;
                            machine: any;
                            poolCapacity?: PeerPoolCapacityBreakdown;
                            revokedTokens?: number;
                            disconnectedPeers?: number;
                            sync?: UpdateMachineSyncResult;
                        }>(
                            "machines",
                            "update",
                            {
                                ...input,
                                _settingsAuth: mintSettingsRpcAuth(tuiProof, {
                                    action: "machines.update",
                                    binding: buildSettingsRpcSessionBinding(hub.getSessionId() ?? ""),
                                    secret: hub.getSettingsSecret?.(),
                                }),
                            },
                            { timeoutMs: 25_000 },
                        );
                        if (res?.ok && res.machine) {
                            return {
                                ok: true,
                                machine: res.machine,
                                poolCapacity: res.poolCapacity,
                                revokedTokens: res.revokedTokens,
                                disconnectedPeers: res.disconnectedPeers,
                                sync: res.sync,
                            };
                        }
                    } catch (err) {
                        return { ok: false, error: err instanceof Error ? err.message : String(err) };
                    }
                }
                if (getRemoteHubConfig(cwd)) return noRemoteHub();
                clearSettingsCache();
                const current = readConfiguredRemoteMachines(cwd);
                const idx = current.findIndex((m) => m.alias === input.alias);
                if (idx === -1) return { ok: false, error: `Remote machine "${input.alias}" not found` };
                const existing = current[idx]!;
                const normalized = mergeRemoteMachineUpdate(existing, {
                    nextAlias: input.nextAlias,
                    host: input.host,
                    port: input.port,
                    user: input.user,
                    identityFile: input.identityFile,
                    maxPeers: input.maxPeers,
                    enabled: input.enabled,
                });
                if (!normalized.ok) return { ok: false, error: normalized.error };
                const renamed = normalized.value.alias !== existing.alias;
                const connectionChanged =
                    normalized.value.host !== existing.host ||
                    normalized.value.port !== existing.port ||
                    normalized.value.user !== existing.user ||
                    (normalized.value.identityFile ?? "") !== (existing.identityFile ?? "");
                if (renamed || connectionChanged) {
                    return {
                        ok: false,
                        error: "Renaming or changing connection fields requires an active pi-ws-server hub connection so active remote peers and spawn slots can be verified.",
                    };
                }
                const next = [...current];
                next[idx] = normalized.value;
                const saved = mutateSetting(tuiProof, cwd, "global", "remote_machines", next);
                if (!saved.ok) return { ok: false, error: saved.error };
                const sync: UpdateMachineSyncResult = { attempted: false, ok: true };
                return { ok: true, machine: redactRemoteMachine(normalized.value), sync };
            },
            syncMachine: async (alias: string) => {
                const hub = getHub();
                if (hub) {
                    try {
                        const res = await hub.rpc<{
                            ok: boolean;
                            alias: string;
                            remoteSettingsPath?: string;
                            hubWsUrl?: string;
                            error?: string;
                        }>(
                            "machines",
                            "sync",
                            {
                                alias,
                                _settingsAuth: mintSettingsRpcAuth(tuiProof, {
                                    action: "machines.sync",
                                    binding: buildSettingsRpcSessionBinding(hub.getSessionId() ?? ""),
                                    secret: hub.getSettingsSecret?.(),
                                }),
                            },
                            { timeoutMs: 25_000 },
                        );
                        if (res?.ok && res.remoteSettingsPath && res.hubWsUrl) {
                            return { ok: true, alias: res.alias, remoteSettingsPath: res.remoteSettingsPath, hubWsUrl: res.hubWsUrl };
                        }
                        if (res && !res.ok) {
                            return { ok: false, error: res.error || `SSH config sync failed for "${alias}"` };
                        }
                    } catch (err) {
                        return { ok: false, error: err instanceof Error ? err.message : String(err) };
                    }
                }
                if (getRemoteHubConfig(cwd)) return noRemoteHub();
                clearSettingsCache();
                const machine = readConfiguredRemoteMachines(cwd).find((m) => m.alias === alias);
                if (!machine) return { ok: false, error: `Remote machine "${alias}" not found` };
                const res = await provisionLocally(machine);
                if (!res.ok) return { ok: false, error: res.error };
                return { ok: true, alias, remoteSettingsPath: res.remoteSettingsPath, hubWsUrl: res.hubWsUrl };
            },
            syncRex: async (alias: string, opts?: { forceRestart?: boolean }): Promise<SyncRemoteRexResult> => {
                const startedAt = Date.now();
                const hub = getHub();
                if (hub) {
                    try {
                        return await hub.rpc<SyncRemoteRexResult>(
                            "machines",
                            "sync_rex",
                            { alias, ...(opts?.forceRestart ? { forceRestart: true } : {}) },
                            { timeoutMs: DEFAULT_REX_SYNC_RPC_TIMEOUT_MS },
                        );
                    } catch (err) {
                        const msg = err instanceof Error ? err.message : String(err);
                        return {
                            ok: false,
                            alias,
                            target: alias,
                            status: "failed",
                            reason: "upgrade_failed",
                            localVersion: null,
                            remoteVersionBefore: null,
                            remoteVersionAfter: null,
                            channel: "stable",
                            restarted: false,
                            userAction: null,
                            error: msg,
                            durationMs: Date.now() - startedAt,
                        };
                    }
                }
                clearSettingsCache();
                const machine = readConfiguredRemoteMachines(cwd).find((m) => m.alias === alias);
                if (!machine) {
                    return {
                        ok: false,
                        alias,
                        target: alias,
                        status: "failed",
                        reason: "remote_rex_unreachable",
                        localVersion: null,
                        remoteVersionBefore: null,
                        remoteVersionAfter: null,
                        channel: "stable",
                        restarted: false,
                        userAction: null,
                        error: `Remote machine "${alias}" not found`,
                        durationMs: Date.now() - startedAt,
                    };
                }
                const supervisedKeys = supervisedPeerKeys(cachedSupervisionRecords);
                const liveRows = (await fetchHubRows("*")) ?? cachedHubRows;
                const activePeerNames = Array.from(
                    new Set(
                        liveRows
                            .filter(
                                (r) =>
                                    r.remote === true &&
                                    r.machine === alias &&
                                    supervisedKeys.has(`${r.project}::${r.name}`),
                            )
                            .map((r) => r.name),
                    ),
                );
                return await syncRemoteRexViaRex(
                    machine,
                    { forceRestart: opts?.forceRestart === true, activePeerNames },
                    { logger: log },
                );
            },
            syncMachineImage: async (alias: string): Promise<SyncRemotePodmanImageResult> => {
                const startedAt = Date.now();
                const hub = getHub();
                if (hub) {
                    try {
                        return await hub.rpc<SyncRemotePodmanImageResult>("machines", "sync_image", { alias }, { timeoutMs: 1_800_000 });
                    } catch (err) {
                        // Never start a duplicate local sync when the hub RPC threw or timed out while the hub may still be syncing.
                        const msg = err instanceof Error ? err.message : String(err);
                        return { ok: false, alias, targetImage: null, error: msg, durationMs: Date.now() - startedAt };
                    }
                }
                clearSettingsCache();
                const machine = readConfiguredRemoteMachines(cwd).find((m) => m.alias === alias);
                if (!machine) {
                    return { ok: false, alias, targetImage: null, error: `Remote machine "${alias}" not found`, durationMs: 0 };
                }
                const baseImage = String(getSetting(cwd, "coms_peer_sandbox_base_image") || "").trim() || undefined;
                const syncRes = await syncRemotePodmanImageViaRex(machine, {
                    minPiVersion: MIN_PI_VERSION,
                    ...(baseImage ? { baseImage } : {}),
                    logger: log,
                });
                const nowIso = new Date().toISOString();
                if (syncRes.ok) {
                    updateRemoteMachineImageStatus(
                        machine.alias,
                        {
                            targetImage: syncRes.targetImage,
                            imagePresent: true,
                            syncState: "ready",
                            syncMethod: syncRes.method,
                            lastCheckedAt: nowIso,
                            lastSyncedAt: nowIso,
                            error: null,
                        },
                        undefined,
                        log,
                    );
                } else {
                    updateRemoteMachineImageStatus(
                        machine.alias,
                        {
                            targetImage: syncRes.targetImage,
                            imagePresent: false,
                            syncState: "error",
                            syncMethod: syncRes.method ?? null,
                            lastCheckedAt: nowIso,
                            error: syncRes.error,
                        },
                        undefined,
                        log,
                    );
                }
                return syncRes;
            },
            probeMachine: async (alias: string): Promise<RemoteMachineProbeResult> => {
                const hub = getHub();
                if (hub) {
                    try {
                        return await hub.rpc<RemoteMachineProbeResult>("machines", "probe", { alias }, { timeoutMs: 25_000 });
                    } catch { /* fallback to local SSH probe */ }
                }
                clearSettingsCache();
                const machine = readConfiguredRemoteMachines(cwd).find((m) => m.alias === alias);
                const hubBind = String(getSetting(cwd, "pi_ws_bind") || "127.0.0.1");
                const hubPort = Number(getSetting(cwd, "pi_ws_port")) || 19192;
                const probeTarget = resolveHubProbeUrlForRemote({ bind: hubBind, port: hubPort, remoteUrl: getRemoteHubConfig(cwd)?.url });
                const hubProbeUrl = probeTarget.ok ? probeTarget.probeUrl : `http://${hubBind}:${hubPort}/api/health`;
                if (!machine) {
                    return {
                        ok: false,
                        alias,
                        backend: "podman",
                        rexOk: false,
                        backendOk: false,
                        reverseHubOk: false,
                        hubProbeUrl,
                        versions: {},
                        errors: [`Remote machine "${alias}" not found`],
                        latencyMs: 0,
                    };
                }
                const baseImage = String(getSetting(cwd, "coms_peer_sandbox_base_image") || "").trim() || undefined;
                let podmanImage: string;
                try {
                    const targetImg = await resolveTargetPeerImageAsync({
                        ...(baseImage ? { baseImage } : {}),
                        minVersion: MIN_PI_VERSION,
                    });
                    podmanImage = targetImg.tag;
                } catch (err: unknown) {
                    const detail = err instanceof Error ? err.message : String(err);
                    return {
                        ok: false,
                        alias,
                        backend: "podman",
                        rexOk: false,
                        backendOk: false,
                        reverseHubOk: false,
                        hubProbeUrl,
                        versions: {},
                        errors: [`Failed to resolve content-hashed Podman peer image for Rex probe on "${alias}": ${detail}`],
                        latencyMs: 0,
                    };
                }
                return await probeRemoteMachineViaRex(machine, hubProbeUrl, {
                    minPiVersion: MIN_PI_VERSION,
                    podmanImage,
                    logger: log,
                });
            },
            setMachineEnabled: async (alias: string, enabled: boolean) => {
                const hub = getHub();
                if (hub) {
                    try {
                        const res = await hub.rpc<{ ok: boolean; machine: any; disconnectedPeers?: number }>(
                            "machines",
                            "set_enabled",
                            {
                                alias,
                                enabled,
                                _settingsAuth: mintSettingsRpcAuth(tuiProof, {
                                    action: "machines.set_enabled",
                                    binding: buildSettingsRpcSessionBinding(hub.getSessionId() ?? ""),
                                    secret: hub.getSettingsSecret?.(),
                                }),
                            },
                        );
                        if (res?.ok && res.machine) {
                            return { ok: true, machine: res.machine, disconnectedPeers: res.disconnectedPeers ?? 0 };
                        }
                    } catch (err) {
                        return { ok: false, error: err instanceof Error ? err.message : String(err) };
                    }
                }
                if (getRemoteHubConfig(cwd)) return noRemoteHub();
                clearSettingsCache();
                const current = readConfiguredRemoteMachines(cwd);
                const idx = current.findIndex((m) => m.alias === alias);
                if (idx === -1) return { ok: false, error: `Remote machine "${alias}" not found` };
                const updated: RemoteMachineRecord = { ...current[idx]!, enabled };
                const next = [...current];
                next[idx] = updated;
                const saved = mutateSetting(tuiProof, cwd, "global", "remote_machines", next);
                if (!saved.ok) return { ok: false, error: saved.error };
                return { ok: true, machine: redactRemoteMachine(updated), disconnectedPeers: 0 };
            },
            rotateMachineToken: async (alias: string) => {
                const hub = getHub();
                if (hub) {
                    try {
                        const res = await hub.rpc<{
                            ok: boolean;
                            machine: any;
                            plaintextToken?: string;
                            disconnectedPeers?: number;
                            provisioning?: ProvisionRemoteHubConfigResult;
                        }>(
                            "machines",
                            "rotate_token",
                            {
                                alias,
                                _settingsAuth: mintSettingsRpcAuth(tuiProof, {
                                    action: "machines.rotate_token",
                                    binding: buildSettingsRpcSessionBinding(hub.getSessionId() ?? ""),
                                    secret: hub.getSettingsSecret?.(),
                                }),
                            },
                            { timeoutMs: 25_000 },
                        );
                        if (res?.ok && res.machine) {
                            return {
                                ok: true,
                                machine: res.machine,
                                plaintextToken: res.plaintextToken,
                                disconnectedPeers: res.disconnectedPeers ?? 0,
                                provisioning: res.provisioning,
                            };
                        }
                    } catch (err) {
                        return { ok: false, error: err instanceof Error ? err.message : String(err) };
                    }
                }
                if (getRemoteHubConfig(cwd)) return noRemoteHub();
                clearSettingsCache();
                const current = readConfiguredRemoteMachines(cwd);
                const idx = current.findIndex((m) => m.alias === alias);
                if (idx === -1) return { ok: false, error: `Remote machine "${alias}" not found` };
                const { plaintextToken, tokenHash } = mintRemoteMachineToken();
                const updated: RemoteMachineRecord = { ...current[idx]!, tokenHash };
                const next = [...current];
                next[idx] = updated;
                const saved = mutateSetting(tuiProof, cwd, "global", "remote_machines", next);
                if (!saved.ok) return { ok: false, error: saved.error };
                const provisioning = await provisionLocally(updated);
                return { ok: true, machine: redactRemoteMachine(updated), plaintextToken, disconnectedPeers: 0, provisioning };
            },
            removeMachine: async (alias: string) => {
                const hub = getHub();
                if (hub) {
                    try {
                        const res = await hub.rpc<{ ok: boolean; alias: string; revokedTokens?: number; disconnectedPeers?: number }>(
                            "machines",
                            "remove",
                            {
                                alias,
                                _settingsAuth: mintSettingsRpcAuth(tuiProof, {
                                    action: "machines.remove",
                                    binding: buildSettingsRpcSessionBinding(hub.getSessionId() ?? ""),
                                    secret: hub.getSettingsSecret?.(),
                                }),
                            },
                        );
                        if (res?.ok) {
                            return { ok: true, alias, revokedTokens: res.revokedTokens ?? 0, disconnectedPeers: res.disconnectedPeers ?? 0 };
                        }
                    } catch (err) {
                        return { ok: false, error: err instanceof Error ? err.message : String(err) };
                    }
                }
                if (getRemoteHubConfig(cwd)) return noRemoteHub();
                clearSettingsCache();
                const current = readConfiguredRemoteMachines(cwd);
                const next = current.filter((m) => m.alias !== alias);
                if (next.length === current.length) return { ok: false, error: `Remote machine "${alias}" not found` };
                const saved = mutateSetting(tuiProof, cwd, "global", "remote_machines", next);
                if (!saved.ok) return { ok: false, error: saved.error };
                return { ok: true, alias, revokedTokens: 0, disconnectedPeers: 0 };
            },
        };
    };

    const comsMachinesCmdHandler = async (_args: string, ctx: any) => {
        const cwd = ctx?.cwd || liveCtx?.cwd || process.cwd();
        if (!isRemoteMachinesEnabled(cwd)) {
            ctx?.ui?.notify?.(REMOTE_MACHINES_DISABLED_HINT, "warning");
            return;
        }

        if (!hasInteractiveTui(ctx) || isBrowserDispatch(ctx)) {
            const { listMachines, getHubToken, getHubWsUrl, getPodmanTargetImage, getPoolCapacity } =
                buildComsMachinesReadDeps(cwd);
            const [machines, hubToken, hubWsUrl, podmanTargetImage, poolCapacity] = await Promise.all([
                listMachines(),
                getHubToken(),
                getHubWsUrl(),
                getPodmanTargetImage(),
                getPoolCapacity(),
            ]);
            try { ctx?.ui?.notify?.(formatComsMachinesPlainText(machines, hubToken, hubWsUrl, podmanTargetImage, poolCapacity), "info"); } catch {}
            return;
        }

        const tuiAuth = authorizeInteractiveTuiSettingsMutation(ctx, "coms-machines");
        if (!tuiAuth.ok) {
            try { ctx?.ui?.notify?.(tuiAuth.error, "error"); } catch {}
            return;
        }

        await openComsMachinesOverlay(ctx, buildComsMachinesOverlayDeps(ctx, cwd, tuiAuth.proof));
    };

    pi.registerCommand("coms-machines", {
        description: "Manage remote machine pool (add, edit, probe SSH/hub, enable/disable, rotate token, remove)",
        handler: comsMachinesCmdHandler,
    });

    interface SessionReloadResultItem {
        sessionId: string;
        cname?: string;
        project: string;
        ok: boolean;
        reloaded: boolean;
        queued?: boolean;
        mode?: string;
        reason?: string;
    }

    const postWsHubReloadHttp = (
        payload: Record<string, unknown>,
    ): Promise<{ ok: boolean; results?: SessionReloadResultItem[]; error?: string } | null> => {
        const target = resolveWsHubConnection({
            wsHubUrl: options.wsHubUrl,
            wsHubToken: options.wsHubToken,
        });
        if (!target) return Promise.resolve(null);
        return new Promise((resolve) => {
            const body = JSON.stringify(payload);
            const headers: Record<string, string | number> = {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(body, "utf8"),
                ...(target.token ? { Authorization: `Bearer ${target.token}` } : {}),
            };
            const reqFn = target.httpBaseUrl.startsWith("https:") ? https.request : http.request;
            const req = reqFn(
                {
                    hostname: target.host,
                    port: target.port,
                    path: "/api/reload",
                    method: "POST",
                    headers,
                    timeout: 12_000,
                    agent: false,
                },
                (res) => {
                    let raw = "";
                    res.setEncoding("utf8");
                    res.on("data", (chunk: string) => {
                        if (raw.length < 256_000) raw += chunk;
                    });
                    res.on("end", () => {
                        try {
                            const parsed = JSON.parse(raw);
                            if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
                                resolve(parsed);
                                return;
                            }
                            resolve({ ok: false, error: parsed?.error ?? `HTTP ${res.statusCode}` });
                        } catch {
                            resolve({ ok: false, error: `HTTP ${res.statusCode ?? 0}` });
                        }
                    });
                },
            );
            req.on("error", (err) => resolve({ ok: false, error: err?.message ?? String(err) }));
            req.on("timeout", () => {
                req.destroy();
                resolve({ ok: false, error: "timeout" });
            });
            req.write(body);
            req.end();
        });
    };

    const SELF_RELOAD_QUEUED_DIRECTIVE =
        "⚠️ Self-reload is queued for THIS session and will NOT execute until you end this turn (idle). Stop making tool calls now and finish your reply — the reload will run immediately once idle and you will be resumed automatically on the new runtime.";

    const formatReloadResults = (results: SessionReloadResultItem[], selfQueued = false): string => {
        if (results.length === 0) {
            return "No matching connected peers or sessions found to reload.";
        }
        const lines = results.map((r) => {
            const label = r.cname ? `${r.cname}·${r.project}` : `${r.sessionId} (${r.project})`;
            if (!r.ok) return `- ${label}: failed (${r.reason ?? "unknown"})`;
            if (r.queued) return `- ${label}: queued until idle${r.mode ? ` (${r.mode})` : ""}`;
            return `- ${label}: reloading${r.mode ? ` (${r.mode})` : ""}`;
        });
        const okCount = results.filter((r) => r.ok && r.reloaded).length;
        const failCount = results.length - okCount;
        const header = `Reload requested for ${results.length} target(s): ${okCount} accepted${failCount > 0 ? `, ${failCount} failed` : ""}.`;
        const body = `${header}\n${lines.join("\n")}`;
        return selfQueued ? `${body}\n\n${SELF_RELOAD_QUEUED_DIRECTIVE}` : body;
    };

    const reloadPeersViaWsHub = async (
        params: {
            name?: string;
            all?: boolean;
            self?: boolean;
            project?: string;
            includeSessions?: boolean;
            force?: boolean;
            agentInitiated?: boolean;
        },
        useCtx?: any,
    ): Promise<{ ok: boolean; results: SessionReloadResultItem[]; text: string; selfQueued: boolean }> => {
        const ctxRef = useCtx ?? liveCtx;
        const name = typeof params.name === "string" && params.name.trim() ? params.name.trim() : undefined;
        const all = params.all === true;
        const self = params.self === true;
        const agentInitiated = params.agentInitiated === true;
        const rawProject = typeof params.project === "string" && params.project.trim() ? params.project.trim() : undefined;
        const scopedProject =
            rawProject === "*" || rawProject?.toLowerCase() === "all"
                ? undefined
                : (rawProject ?? ownProject(ctxRef));
        if (!name && !all && !self) {
            return {
                ok: false,
                results: [],
                text: "Specify peer `name`, `all: true`, or `self: true` to reload peers.",
                selfQueued: false,
            };
        }
        const trimNonEmpty = (v: unknown): string | undefined =>
            typeof v === "string" && v.trim() ? v.trim() : undefined;
        const selfSessionId =
            trimNonEmpty(typeof ctxRef?.sessionManager?.getSessionId === "function" ? ctxRef.sessionManager.getSessionId() : null) ??
            trimNonEmpty(process.env.PI_SESSION_ID) ??
            trimNonEmpty(runtime.getSelf()?.sessionId);
        if (self && !selfSessionId) {
            log.warn("coms_peer_reload_missing_self_session_id", { name: name ?? null, all });
            return {
                ok: false,
                results: [],
                text: "Cannot resolve current session ID to reload self.",
                selfQueued: false,
            };
        }
        const selfOnly = self && !name && !all;

        const rpcParams: Record<string, unknown> = selfOnly
            ? {
                  sessionId: selfSessionId,
                  ...(params.force === true ? { force: true } : {}),
                  ...(agentInitiated ? { continueSessionId: selfSessionId } : {}),
              }
            : {
                  ...(name ? { name } : {}),
                  ...(all ? { all: true } : {}),
                  ...(scopedProject ? { project: scopedProject } : {}),
                  includeSessions: params.includeSessions === true,
                  ...(params.force === true ? { force: true } : {}),
                  ...(self
                      ? {
                            includeSessionId: selfSessionId,
                            ...(agentInitiated ? { continueSessionId: selfSessionId } : {}),
                        }
                      : selfSessionId
                        ? { excludeSessionId: selfSessionId }
                        : {}),
              };

        const bridgeKey = resolveBridgeSessionKey(ctxRef);
        const hubClient =
            runtime.getWsHubClient() ??
            publishedWsHubClient(bridgeKey) ??
            (await waitForPublishedWsHubClient(bridgeKey, 1500, ctxRef));

        try {
            let response: { ok?: boolean; results?: SessionReloadResultItem[]; error?: string } | null = null;
            if (hubClient?.isConnected()) {
                response = await hubClient.rpc<{ ok: boolean; results: SessionReloadResultItem[] }>(
                    "session",
                    "reload",
                    rpcParams,
                );
            } else {
                response = await postWsHubReloadHttp(rpcParams);
            }
            if (!response) {
                return {
                    ok: false,
                    results: [],
                    text: "pi-ws-server is not connected or reachable; cannot reload peers.",
                    selfQueued: false,
                };
            }
            if (response.ok === false) {
                const results = Array.isArray(response.results) ? response.results : [];
                const reason = response.error ?? results.find((r) => !r.ok && r.reason)?.reason ?? "unknown error";
                return {
                    ok: false,
                    results,
                    text: `Reload failed: ${reason}`,
                    selfQueued: false,
                };
            }
            const results = Array.isArray(response.results) ? response.results : [];
            const anyOk = results.some((r) => r.ok && r.reloaded);
            const selfQueued = Boolean(
                self &&
                    selfSessionId &&
                    params.force !== true &&
                    results.some((r) => r.sessionId === selfSessionId && r.ok === true && r.queued === true),
            );
            if (agentInitiated && selfQueued) {
                selfReloadQueuedForTurn = true;
                log.info("coms_self_reload_turn_guard_armed", { sessionId: selfSessionId });
            }
            log.info("coms_peer_reload", {
                name: name ?? null,
                all,
                self,
                project: selfOnly ? null : (scopedProject ?? null),
                includeSessions: selfOnly ? false : params.includeSessions === true,
                force: params.force === true,
                selfQueued,
                matched: results.length,
                okCount: results.filter((r) => r.ok && r.reloaded).length,
            });
            return {
                ok: results.length > 0 && anyOk,
                results,
                text: formatReloadResults(results, agentInitiated && selfQueued),
                selfQueued,
            };
        } catch (err: any) {
            const msg = err instanceof Error ? err.message : String(err);
            log.warn("coms_peer_reload_failed", { name: name ?? null, all, self, error: msg });
            return { ok: false, results: [], text: `Reload failed: ${msg}`, selfQueued: false };
        }
    };

    pi.registerCommand("reload-peers", {
        description: "Reload connected COMS peers via pi-ws-server (/reload-peers [name|all] [--self] [--project <p|*>] [--sessions] [--force])",
        handler: async (args: string, ctx: any) => {
            if (isHeadlessChildSession()) {
                log.warn("coms_reload_peers_supervised_peer_blocked", { args: (args || "").trim() || null });
                if (ctx?.hasUI && typeof ctx?.ui?.notify === "function") {
                    ctx.ui.notify(
                        "Refused: /reload-peers is blocked inside supervised COMS peers and subagent children. Ask the host orchestrator to reload peers.",
                        "warning",
                    );
                }
                return;
            }
            const tokens = (args || "").trim().split(/\s+/).filter(Boolean);
            let targetName: string | undefined;
            let all = false;
            let self = false;
            let includeSessions = false;
            let force = false;
            let project: string | undefined;
            for (let i = 0; i < tokens.length; i++) {
                const tok = tokens[i];
                if (tok === "--self") {
                    self = true;
                } else if (tok === "--sessions" || tok === "--include-sessions") {
                    includeSessions = true;
                } else if (tok === "--force" || tok === "-f") {
                    force = true;
                } else if (tok === "--project" && i + 1 < tokens.length) {
                    project = tokens[++i];
                } else if (tok.startsWith("--project=")) {
                    project = tok.slice("--project=".length);
                } else if (tok === "all" || tok === "*") {
                    all = true;
                } else if (!tok.startsWith("-") && !targetName) {
                    targetName = tok;
                }
            }
            if (!targetName && !all && !self) {
                all = true;
            }
            if (!project) project = ownProject(ctx);
            const res = await reloadPeersViaWsHub(
                { name: targetName, all, self, project, includeSessions, force },
                ctx,
            );
            if (ctx?.hasUI && typeof ctx?.ui?.notify === "function") {
                ctx.ui.notify(res.text, res.ok ? "info" : "warning");
            }
        },
    });

    // ── Agent-facing activation ──────────────────────────────────────────
    try {
        pi.registerTool({
            name: "coms_start",
            label: "coms start",
            exposure: "codemode",
            namespace: TOOL_NAMESPACES.coms,
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
            description: "Activate coms for THIS session (registers identity and enables coms_send/coms_broadcast/coms_queue_*/coms_tasks_*; starts no new process).",
            parameters: Type.Object({
                cname: Type.Optional(Type.String({ description: "Peer name (default: agent-<id suffix>)" })),
                purpose: Type.Optional(Type.String({ description: "One-line work summary" })),
                project: Type.Optional(Type.String({ description: "Project namespace (default: from cwd)" })),
                explicit: Type.Optional(Type.Boolean({ description: "Hide from auto-discovery; addressable by exact name only" })),
            }),
            async execute(_id: string, params: any, _signal?: any, _onUpdate?: any, ctx?: any) {
                const parts: string[] = [];
                if (params?.cname) parts.push("--cname", String(params.cname));
                if (params?.project) parts.push("--project", String(params.project));
                if (params?.explicit === true) parts.push("--explicit");
                const directOverrides: Partial<ComsPeerFlagOverrides> | undefined =
                    params?.purpose ? { purpose: String(params.purpose) } : undefined;
                const useCtx = ctx ?? liveCtx;
                if (!useCtx) return { content: [{ type: "text" as const, text: "coms_start: no live session context — try again once the session is ready." }], details: { ok: false, active: false } };
                const result = await activateComs(parts, useCtx, "tool", directOverrides);
                return { content: [{ type: "text" as const, text: result.message }], details: { ok: result.ok, active } };
            },
        });
        pi.registerTool({
            name: "coms_stop",
            label: "coms stop",
            exposure: "codemode",
            namespace: TOOL_NAMESPACES.coms,
            annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
            description: "Stop coms for THIS session: stop advertising this peer and drop the coms tools.",
            defaultActive: false,
            parameters: Type.Object({}),
            async execute(_id?: string, _params?: any, _signal?: any, _onUpdate?: any, ctx?: any) {
                autoStartEpoch++;
                clearDeferredAutoStart();
                extra = { ...extra, stoppedByUser: true };
                persistCurrentState();
                const pending = autoStartInFlight ?? activation;
                if (pending) {
                    try { await pending; } catch { /* activation errors are logged by the caller */ }
                }
                const hadActive = active || runtime.isActive();
                if (hadActive) {
                    try { await runtime.stop({ reason: "stop" }); } catch (e: unknown) { log.warn("coms_stop shutdown threw", e instanceof Error ? e.message : String(e)); }
                }
                active = false;
                extra = { ...extra, stoppedByUser: true };
                syncComsActive(false, ctx);
                syncComsActiveTools(pi, gatedTools, false);
                persistCurrentState();
                return {
                    content: [{ type: "text" as const, text: hadActive ? "coms stopped for this session." : "coms is not active." }],
                    details: { ok: true, active: false },
                };
            },
        });
        gatedTools.add("coms_stop");
    } catch (e: unknown) {
        log.warn("registering coms_start/coms_stop failed", e instanceof Error ? e.message : String(e));
    }

    // ── PC-wide peer inventory & coordination (100% via pi-ws-server) ───
    const readSupervisionRecords = (): SupervisionRecord[] => cachedSupervisionRecords;

    const markCachedSupervisionStopped = (
        name: string,
        project: string,
        stoppedAt: string,
        expectedRexBlockId?: string,
    ): void => {
        cachedSupervisionRecords = markSupervisionRecordStoppedInList(cachedSupervisionRecords, {
            name,
            project,
            stoppedAt,
            ...(expectedRexBlockId ? { expectedRexBlockId } : {}),
        });
    };

    const attachCreatedBy = (rows: RegistryRow[], records = readSupervisionRecords()): RegistryRow[] =>
        attachSupervisionMeta(rows, records);

    const ownProject = (ctxOverride?: any): string => {
        const selfProj = runtime.getSelf()?.project;
        if (selfProj) {
            log.debug("coms_own_project", { project: selfProj, source: "runtime-self" });
            return selfProj;
        }
        const activeProj = String(flagValues.get("project") ?? "").trim();
        if (active && activeProj) {
            log.debug("coms_own_project", { project: activeProj, source: "active-flag" });
            return activeProj;
        }
        const cwd = ctxOverride?.cwd || liveCtx?.cwd || process.cwd();
        const derived = cwd.replace(/^[\\/]+/, "").replace(/[\\/]+/g, "__");
        log.debug("coms_own_project", { project: derived, source: "cwd" });
        return derived;
    };

    const queryLivePeers = (
        params: { project?: string; name?: string; includeExplicit?: boolean },
        hubRows?: RegistryRow[] | null,
    ): { rows: RegistryRow[]; text: string } => {
        if (params.project && !isValidProjectNamespace(params.project)) {
            log.warn("coms_peers_invalid_project", { project: params.project });
            return {
                rows: [],
                text: `No peers in project "${params.project}". Pass project:"*" for every project on this machine.`,
            };
        }
        const baseRows = hubRows ?? cachedHubRows;
        const rows = filterRegistry(attachCreatedBy(baseRows), {
            project: params.project,
            name: params.name,
            includeExplicit: params.includeExplicit,
        });
        rows.sort((a, b) => (a.project === b.project ? a.name.localeCompare(b.name) : a.project.localeCompare(b.project)));
        log.debug("coms_peers", {
            project: params.project ?? "*",
            name: params.name ?? null,
            include_explicit: params.includeExplicit === true,
            count: rows.length,
        });
        if (rows.length > 0) return { rows, text: formatPeerTable(rows, readConfiguredRemoteMachines()) };
        const scope = params.project ? `project "${params.project}"` : "any project";
        const sought = params.name ? `peer "${params.name}"` : "peers";
        const hint = params.project ? " Pass project:\"*\" for every project on this machine." : "";
        return { rows, text: `No ${sought} in ${scope}.${hint}` };
    };

    const listPeers = (
        params: { project?: string; name?: string; includeExplicit?: boolean },
        hubRows?: RegistryRow[] | null,
    ): string => queryLivePeers(params, hubRows).text;

    const fetchHubSnapshot = async (
        project?: string,
        fetchOpts?: { throwOnAuthError?: boolean },
    ): Promise<{
        rows: RegistryRow[];
        supervisionRecords: SupervisionRecord[];
        spawnSlots: SpawnSlotReservation[];
        waiters: SpawnSlotWaiter[];
        spawnWaiters: number;
        waitingForSlot: boolean;
        activeSupervisedPeers: number;
        activeLocalSupervisedPeers?: number;
        activePeersByMachine?: Record<string, number>;
        poolCapacity?: PeerPoolCapacityBreakdown;
    } | null> => {
        const scopedProject = project && project !== "*" ? project : undefined;
        let rawSnap: {
            peers?: any[];
            supervisionRecords?: SupervisionRecord[];
            spawnSlots?: SpawnSlotReservation[];
            waiters?: SpawnSlotWaiter[];
            spawnWaiters?: number;
            waitingForSlot?: boolean;
            activeSupervisedPeers?: number;
            activeLocalSupervisedPeers?: number;
            activePeersByMachine?: Record<string, number>;
            poolCapacity?: PeerPoolCapacityBreakdown;
        } | null = null;
        const activeHub = getConnectedWsHubClient(liveCtx);
        if (activeHub?.isConnected()) {
            try {
                const res = await activeHub.rpc<any>(
                    "coms",
                    "peers",
                    scopedProject ? { project: scopedProject } : {},
                );
                if (res && Array.isArray(res.peers)) {
                    rawSnap = res;
                }
            } catch { /* fall through to HTTP fetch */ }
        }
        if (rawSnap === null) {
            rawSnap = await fetchWsHubComsSnapshot({
                project: scopedProject,
                ...resolveComsWsHubOpts(),
                ...(fetchOpts?.throwOnAuthError ? { throwOnAuthError: true } : {}),
            });
        }
        if (rawSnap === null) {
            if (!scopedProject) {
                cachedHubRows = [];
                cachedSupervisionRecords = [];
                cachedSpawnSlots = [];
                cachedSpawnWaiters = [];
                cachedPoolCapacity = null;
            }
            return null;
        }
        const rows = wsHubPeersToRegistryRows(
            (rawSnap.peers ?? []).filter((p) => p && typeof p.coms_session_id === "string" && typeof p.name === "string"),
        );
        const supervisionRecords = Array.isArray(rawSnap.supervisionRecords) ? rawSnap.supervisionRecords : [];
        const spawnSlots = Array.isArray(rawSnap.spawnSlots) ? rawSnap.spawnSlots : [];
        const waiters = Array.isArray(rawSnap.waiters) ? rawSnap.waiters : [];
        const spawnWaiters = typeof rawSnap.spawnWaiters === "number" ? rawSnap.spawnWaiters : waiters.length;
        const waitingForSlot = typeof rawSnap.waitingForSlot === "boolean" ? rawSnap.waitingForSlot : spawnWaiters > 0;
        const activeSupervisedPeers =
            typeof rawSnap.activeSupervisedPeers === "number" ? rawSnap.activeSupervisedPeers : spawnSlots.length;
        const activeLocalSupervisedPeers =
            typeof rawSnap.activeLocalSupervisedPeers === "number" ? rawSnap.activeLocalSupervisedPeers : undefined;
        const activePeersByMachine =
            rawSnap.activePeersByMachine && typeof rawSnap.activePeersByMachine === "object" && !Array.isArray(rawSnap.activePeersByMachine)
                ? rawSnap.activePeersByMachine
                : undefined;
        const poolCapacity =
            rawSnap.poolCapacity && typeof rawSnap.poolCapacity === "object" && !Array.isArray(rawSnap.poolCapacity)
                ? rawSnap.poolCapacity
                : undefined;
        if (!scopedProject) {
            cachedHubRows = rows;
            cachedSupervisionRecords = supervisionRecords;
            cachedSpawnSlots = spawnSlots;
            cachedSpawnWaiters = waiters;
            if (poolCapacity) cachedPoolCapacity = poolCapacity;
        } else if (supervisionRecords.length > 0 || cachedSupervisionRecords.length === 0) {
            // Merge scoped supervision records so project-filtered fetches keep supervision metadata fresh.
            const merged = new Map<string, SupervisionRecord>(
                cachedSupervisionRecords.map((r) => [`${r.project ?? "default"}::${r.cname}`, r]),
            );
            for (const rec of supervisionRecords) {
                if (rec?.cname) merged.set(`${rec.project ?? "default"}::${rec.cname}`, rec);
            }
            cachedSupervisionRecords = [...merged.values()];
        }
        return {
            rows,
            supervisionRecords,
            spawnSlots,
            waiters,
            spawnWaiters,
            waitingForSlot,
            activeSupervisedPeers,
            ...(activeLocalSupervisedPeers !== undefined ? { activeLocalSupervisedPeers } : {}),
            ...(activePeersByMachine ? { activePeersByMachine } : {}),
            ...(poolCapacity ? { poolCapacity } : {}),
        };
    };

    const fetchHubRows = async (
        project?: string,
        fetchOpts?: { throwOnAuthError?: boolean },
    ): Promise<RegistryRow[] | null> => {
        const snap = await fetchHubSnapshot(project, fetchOpts);
        return snap ? snap.rows : null;
    };

    const reserveSpawnSlotOnHub = async (params: {
        name: string;
        project: string;
        machine?: string;
        autoPlace?: boolean;
        excludeMachines?: string[];
        maxConcurrentPeers?: number;
        ownerPid: number;
    }) => {
        const activeHub = runtime.getWsHubClient();
        if (activeHub?.isConnected()) {
            try {
                return await activeHub.rpc<
                    | {
                          ok: true;
                          allowed: true;
                          machine?: string;
                          spilledOver?: boolean;
                          slot: SpawnSlotReservation | null;
                          activeCount: number;
                          maxPeers: number;
                          poolCapacity?: PeerPoolCapacityBreakdown;
                      }
                    | {
                          ok: false;
                          allowed: false;
                          machine?: string;
                          activeCount: number;
                          maxPeers: number;
                          poolCapacity?: PeerPoolCapacityBreakdown;
                          message: string;
                      }
                >("coms", "slot.reserve", params, { timeoutMs: 3_000 });
            } catch (err) {
                // Next try: HTTP.
                log.warn("coms_spawn_slot_rpc_failed", { error: err instanceof Error ? err.message : String(err) });
            }
        }
        return await reserveWsHubSpawnSlot(params, {
            wsHubUrl: options.wsHubUrl,
            wsHubToken: options.wsHubToken,
            timeoutMs: 3_000,
        });
    };

    const releaseSpawnSlotOnHub = async (params: { token?: string; name?: string; project?: string }): Promise<void> => {
        const activeHub = runtime.getWsHubClient();
        if (activeHub?.isConnected()) {
            try {
                await activeHub.rpc("coms", "slot.release", params, { timeoutMs: 2_000 });
                return;
            } catch { /* fall through to HTTP */ }
        }
        try {
            await releaseWsHubSpawnSlot(params, {
                wsHubUrl: options.wsHubUrl,
                wsHubToken: options.wsHubToken,
                timeoutMs: 2_000,
            });
        } catch { /* best-effort */ }
    };

    /** Record a peer's piSessionId into its supervision record on `pi-ws-server` before shutdown so `r` revive can resume it (#1934). */
    const persistPeerSessionForRevive = (row: RegistryRow): void => {
        if (!row.piSessionId) return;
        const payload = {
            name: row.name,
            project: row.project,
            piSessionId: row.piSessionId,
        };
        const activeHub = runtime.getWsHubClient();
        if (activeHub?.isConnected()) {
            void activeHub
                .rpc("coms", "supervision.set_session", payload, { timeoutMs: 1_500 })
                .then(() => {
                    log.debug("coms_peer_session_persisted_for_revive", { name: row.name, project: row.project, via: "ws" });
                })
                .catch((err: unknown) => {
                    log.debug("coms_peer_session_persist_failed", {
                        name: row.name,
                        project: row.project,
                        error: err instanceof Error ? err.message : String(err),
                    });
                });
            return;
        }
        void setWsHubSupervisionSession(payload, {
            wsHubUrl: options.wsHubUrl,
            wsHubToken: options.wsHubToken,
            timeoutMs: 1_500,
        }).catch((err: unknown) => {
            log.debug("coms_peer_session_persist_failed", {
                name: row.name,
                project: row.project,
                error: err instanceof Error ? err.message : String(err),
            });
        });
    };

    const peerKey = (peer: { project?: string | null; cname?: string | null }): string => `${peer.project ?? ownProject()}::${(peer.cname ?? "").trim()}`;

    const spawnSupervisedPeer = async (params: PeerSpawnParams): Promise<{ ok: true; pid: number | null; building?: boolean; machine?: string; message: string } | { ok: false; pid: null; message: string }> => {
        const resolvedProject = params.project ?? ownProject();
        const resolvedCwd = params.cwd ?? (liveCtx?.cwd || process.cwd());
        const trimmedName = (params.cname ?? "").trim();
        const requestedMachineRaw = (params.machine ?? "").trim();
        const isExplicitLocal = requestedMachineRaw.toLowerCase() === "local";
        const isExplicitRemote = requestedMachineRaw.length > 0 && !isExplicitLocal;
        const remoteEnabled = readRemoteMachinesEnabled(resolvedCwd);
        if (remoteEnabled && !isExplicitLocal) await refreshHubMachines(resolvedCwd);
        const configuredMachines = readConfiguredRemoteMachines(resolvedCwd);
        const maxConcurrentPeers = readMaxConcurrentPeers(resolvedCwd);

        const tagWaitlistIfRequested = (baseMessage: string, targetMachine?: string): string => {
            if (!params.tagWaitlistOnCap || params.signal?.aborted) return baseMessage;
            waitlistCwd = resolvedCwd;
            const requestedModel = params.provider && params.model
                ? `${params.provider}/${params.model}`
                : (params.model || undefined);
            const tagged = peerSlotWaitlist.tagWaiting({
                name: trimmedName,
                project: resolvedProject,
                cwd: resolvedCwd,
                model: requestedModel,
                ...(targetMachine ? { machine: targetMachine } : {}),
                sessionId: params.waitlistSessionId ?? resolveWaiterSessionId(),
            });
            return tagged ? `${baseMessage} ${PEER_SLOT_WAITLIST_ERROR_SUFFIX}` : baseMessage;
        };

        const launchRemoteOnMachine = async (
            machine: RemoteMachineRecord,
            slotToken: string | null,
            liveRowsOverride?: RegistryRow[] | null,
            launchOpts?: { deferFailureCallback?: boolean },
        ): Promise<{ ok: true; pid: number | null; machine: string; message: string } | { ok: false; pid: null; message: string }> => {
            const releaseRemoteSlot = () => {
                if (!slotToken) return;
                const tok = slotToken;
                slotToken = null;
                void releaseSpawnSlotOnHub({ token: tok });
            };
            const hubBind = String(readSettingFn(resolvedCwd, "pi_ws_bind") || "127.0.0.1");
            const hubPort = Number(readSettingFn(resolvedCwd, "pi_ws_port")) || 19192;
            const hubConn = resolveWsHubConnection({
                wsHubUrl: options.wsHubUrl,
                wsHubToken: options.wsHubToken,
            });
            const localHubHttpBaseUrl = hubConn?.httpBaseUrl ?? `http://127.0.0.1:${hubPort}`;
            const remoteHubUrl = getRemoteHubConfig(resolvedCwd)?.url;
            const liveRows = liveRowsOverride ?? (await fetchHubRows("*")) ?? cachedHubRows;
            let remoteRes: Awaited<ReturnType<typeof spawnRemotePeerFn>>;
            try {
                remoteRes = await spawnRemotePeerFn({
                    cname: trimmedName,
                    project: resolvedProject,
                    cwd: resolvedCwd,
                    purpose: params.purpose,
                    provider: params.provider,
                    model: params.model,
                    machineAlias: machine.alias,
                    machines: configuredMachines,
                    activeHubRows: liveRows,
                    hubBind,
                    hubPort,
                    localHubHttpBaseUrl,
                    ...(remoteHubUrl ? { hubUrl: remoteHubUrl } : {}),
                    ...(hubConn?.token ? { hubToken: hubConn.token } : {}),
                    agentDir: resolvePiAgentDir(),
                    podmanBaseImage: String(readSettingFn(resolvedCwd, "coms_peer_sandbox_base_image") || "").trim() || undefined,
                    podmanCpus: Number(readSettingFn(resolvedCwd, "coms_peer_sandbox_cpus")) || 4,
                    podmanMemory: String(readSettingFn(resolvedCwd, "coms_peer_sandbox_memory") || "4g"),
                    podmanPidsLimit: Number(readSettingFn(resolvedCwd, "coms_peer_sandbox_pids_limit")) || 512,
                    hubLeaseMs: Math.max(0, Math.floor(Number(readSettingFn(resolvedCwd, "remote_peer_hub_lease_seconds")) || 0)) * 1000,
                    remoteMachinesEnabled: remoteEnabled,
                    createdBy: "agent",
                    parentSessionId: params.waitlistSessionId ?? resolveWaiterSessionId(),
                    ...(params.signal ? { signal: params.signal } : {}),
                });
            } catch (err: unknown) {
                releaseRemoteSlot();
                if (!launchOpts?.deferFailureCallback) params.onSpawnFailure?.();
                const error = err instanceof Error ? err.message : String(err);
                log.error("coms_remote_peer_spawn_error", { cname: trimmedName || null, machine: machine.alias, error });
                return { ok: false, pid: null, message: `coms peer spawn (${machine.alias}): ${error}` };
            }
            if (!remoteRes.ok) {
                releaseRemoteSlot();
                if (!launchOpts?.deferFailureCallback) params.onSpawnFailure?.();
                return remoteRes;
            }
            peerSlotWaitlist.markSpawnSucceeded(trimmedName, resolvedProject);
            if (params.wakeOnJoin !== false && trimmedName.length > 0) {
                runtime.markPendingSpawnedPeer(resolvedProject, trimmedName);
            }
            return { ok: true, pid: remoteRes.pid, machine: machine.alias, message: remoteRes.message };
        };

        // 1. Explicit remote machine override (`machine: "<alias>"`) — pinned to that remote target only (#1895, #1970).
        if (isExplicitRemote) {
            if (!remoteEnabled) {
                params.onSpawnFailure?.();
                return { ok: false, pid: null, message: REMOTE_MACHINES_DISABLED_HINT };
            }
            const aliasCheck = validateRemoteMachineAlias(requestedMachineRaw);
            if (!aliasCheck.ok) {
                params.onSpawnFailure?.();
                return { ok: false, pid: null, message: aliasCheck.error };
            }
            const targetMachine = configuredMachines.find((m) => m.alias === aliasCheck.value);
            if (!targetMachine) {
                params.onSpawnFailure?.();
                return { ok: false, pid: null, message: `Remote machine "${aliasCheck.value}" is not configured in global remote_machines.` };
            }
            if (!targetMachine.enabled) {
                params.onSpawnFailure?.();
                return { ok: false, pid: null, message: `Remote machine "${targetMachine.alias}" is disabled.` };
            }
            const slotRes = await reserveSpawnSlotOnHub({
                name: trimmedName,
                project: resolvedProject,
                machine: targetMachine.alias,
                maxConcurrentPeers: targetMachine.maxPeers,
                ownerPid: process.pid,
            });
            if (!slotRes) {
                log.warn("coms_spawn_slot_hub_unavailable", {
                    cname: trimmedName || null,
                    project: resolvedProject,
                    machine: targetMachine.alias,
                });
                params.onSpawnFailure?.();
                return {
                    ok: false,
                    pid: null,
                    message: `Cannot spawn peer "${trimmedName || "peer"}": pi-ws-server is unreachable (${hubHint()}) — cannot verify remote machine "${targetMachine.alias}" maxPeers cap.`,
                };
            }
            if (!slotRes.allowed) {
                log.warn("coms_peer_spawn_limit_reached", {
                    cname: trimmedName || null,
                    project: resolvedProject,
                    machine: targetMachine.alias,
                    activeCount: slotRes.activeCount,
                    maxPeers: slotRes.maxPeers,
                    waitlistTagged: Boolean(params.tagWaitlistOnCap),
                });
                params.onSpawnFailure?.();
                return { ok: false, pid: null, message: tagWaitlistIfRequested(slotRes.message, targetMachine.alias) };
            }
            if (slotRes.poolCapacity) cachedPoolCapacity = slotRes.poolCapacity;
            return await launchRemoteOnMachine(targetMachine, slotRes.slot?.token ?? null);
        }

        const supervisor = [
            path.join(resolvePackageRoot(import.meta.url), "scripts", "coms-peer-supervisor.mjs"),
            path.join(resolvePiAgentDir(), "npm", "node_modules", "pi-orchestrator-config", "scripts", "coms-peer-supervisor.mjs"),
            path.join(liveCtx?.cwd || process.cwd(), "scripts", "coms-peer-supervisor.mjs"),
        ].map(candidate => path.resolve(candidate)).find(candidate => existsSync(candidate)) ?? "";

        let reservedSlotToken: string | null = null;
        const releaseSpawnSlot = () => {
            if (!reservedSlotToken) return;
            const tok = reservedSlotToken;
            reservedSlotToken = null;
            void releaseSpawnSlotOnHub({ token: tok });
        };
        const cancelledBeforeLaunch = () => {
            releaseSpawnSlot();
            params.onSpawnFailure?.();
            log.info("coms_peer_spawn_cancelled", { cname: trimmedName || null, project: resolvedProject, launched: false });
            return { ok: false as const, pid: null, message: `Spawn of peer "${trimmedName || "peer"}" was cancelled. No peer was started.` };
        };

        const enabledRemotes = !isExplicitLocal && remoteEnabled ? configuredMachines.filter((m) => m.enabled) : [];

        // 2. Authoritative hub-side mechanical placement & bidirectional spillover when `machine` is omitted
        // and enabled remote machines exist (#1970 — single source of truth on `pi-ws-server`).
        if (enabledRemotes.length > 0) {
            const excludeMachines: string[] = [];
            let lastRemoteLaunchError: string | null = null;
            let selectedLocal = false;
            const maxAttempts = enabledRemotes.length + 2;

            for (let attempt = 0; attempt < maxAttempts; attempt++) {
                const slotRes = await reserveSpawnSlotOnHub({
                    name: trimmedName,
                    project: resolvedProject,
                    autoPlace: true,
                    ...(excludeMachines.length > 0 ? { excludeMachines } : {}),
                    ownerPid: process.pid,
                });
                if (!slotRes) {
                    log.warn("coms_spawn_slot_hub_unavailable", { cname: trimmedName || null, project: resolvedProject });
                    params.onSpawnFailure?.();
                    return {
                        ok: false,
                        pid: null,
                        message: `Cannot spawn peer "${trimmedName || "peer"}": pi-ws-server is unreachable (${hubHint()}) — cannot verify peer pool capacity.`,
                    };
                }
                if (slotRes.poolCapacity) cachedPoolCapacity = slotRes.poolCapacity;
                if (!slotRes.allowed) {
                    params.onSpawnFailure?.();
                    if (lastRemoteLaunchError && excludeMachines.length === enabledRemotes.length && slotRes.poolCapacity && (slotRes.poolCapacity.local.max === 0 || slotRes.poolCapacity.local.active < slotRes.poolCapacity.local.max)) {
                        return { ok: false, pid: null, message: lastRemoteLaunchError };
                    }
                    const fullMsg = lastRemoteLaunchError
                        ? `${slotRes.message} (remote launch error: ${lastRemoteLaunchError})`
                        : slotRes.message;
                    log.warn("coms_peer_spawn_limit_reached", {
                        cname: trimmedName || null,
                        project: resolvedProject,
                        activeCount: slotRes.activeCount,
                        maxPeers: slotRes.maxPeers,
                        waitlistTagged: Boolean(params.tagWaitlistOnCap),
                    });
                    return { ok: false, pid: null, message: tagWaitlistIfRequested(fullMsg) };
                }

                const chosenMachine = (slotRes.machine ?? "local").trim() || "local";
                if (chosenMachine === "local") {
                    reservedSlotToken = slotRes.slot?.token ?? null;
                    log.info("coms_peer_placement_selected", {
                        cname: trimmedName || null,
                        target: "local",
                        spilledOver: slotRes.spilledOver === true,
                    });
                    selectedLocal = true;
                    break;
                }

                const targetMachine = configuredMachines.find((m) => m.alias === chosenMachine);
                if (!targetMachine) {
                    if (slotRes.slot?.token) void releaseSpawnSlotOnHub({ token: slotRes.slot.token });
                    excludeMachines.push(chosenMachine);
                    continue;
                }
                log.info("coms_peer_placement_selected", {
                    cname: trimmedName || null,
                    target: "remote",
                    machine: targetMachine.alias,
                    spilledOver: slotRes.spilledOver === true,
                });
                const remoteRes = await launchRemoteOnMachine(
                    targetMachine,
                    slotRes.slot?.token ?? null,
                    null,
                    { deferFailureCallback: true },
                );
                if (remoteRes.ok) {
                    return remoteRes;
                }
                if (params.signal?.aborted) {
                    params.onSpawnFailure?.();
                    return remoteRes;
                }
                lastRemoteLaunchError = remoteRes.message;
                excludeMachines.push(targetMachine.alias);
                log.warn("coms_peer_placement_remote_fallback", {
                    cname: trimmedName || null,
                    machine: targetMachine.alias,
                    error: remoteRes.message,
                });
            }

            if (!selectedLocal) {
                params.onSpawnFailure?.();
                return {
                    ok: false,
                    pid: null,
                    message: lastRemoteLaunchError ?? `Cannot spawn peer "${trimmedName || "peer"}": no eligible peer pool target available.`,
                };
            }
        } else if (maxConcurrentPeers > 0) {
            // 3. Local-only path (explicit `machine: "local"`, or no enabled remote machines).
            // Atomically enforce `coms_max_concurrent_peers` (0 = unlimited) across ALL Pi processes
            // via `pi-ws-server` (`coms.slot.reserve`) — zero local disk locks or `.slot-*.slot` files (#1934).
            // Fails closed when `pi-ws-server` is unreachable so concurrent launches can never bypass the cap.
            const slotRes = await reserveSpawnSlotOnHub({
                name: trimmedName,
                project: resolvedProject,
                machine: "local",
                maxConcurrentPeers,
                ownerPid: process.pid,
            });
            if (!slotRes) {
                log.warn("coms_spawn_slot_hub_unavailable", { cname: trimmedName || null, project: resolvedProject });
                return {
                    ok: false,
                    pid: null,
                    message: `Cannot spawn peer "${trimmedName || "peer"}": pi-ws-server is unreachable (${hubHint()}) — cannot verify coms_max_concurrent_peers cap.`,
                };
            }
            if (slotRes.poolCapacity) cachedPoolCapacity = slotRes.poolCapacity;
            if (!slotRes.allowed) {
                log.warn("coms_peer_spawn_limit_reached", {
                    cname: trimmedName || null,
                    project: resolvedProject,
                    machine: "local",
                    activeCount: slotRes.activeCount,
                    maxPeers: slotRes.maxPeers,
                    waitlistTagged: Boolean(params.tagWaitlistOnCap),
                });
                return {
                    ok: false,
                    pid: null,
                    message: tagWaitlistIfRequested(slotRes.message, isExplicitLocal ? "local" : undefined),
                };
            }
            reservedSlotToken = slotRes.slot?.token ?? null;
        }
        if (params.signal?.aborted) return cancelledBeforeLaunch();

        // Global `coms_peer_sandbox` setting is the sole authority for peer sandboxing.
        // Read AFTER acquiring the cap lock so policy changes during lock contention are always honored,
        // and ignore any caller-supplied `sandbox` field so LLMs or legacy callers can never override it.
        const effectiveSandbox = readConfiguredSandbox(resolvedCwd);
        if (params.sandbox !== undefined && params.sandbox !== null) {
            log.warn("coms_spawn_sandbox_override_ignored", {
                cname: trimmedName || params.cname || null,
                requestedSandbox: params.sandbox,
                effectiveSandbox,
            });
        }

        let podmanImage: string | undefined;
        let podmanCpus: number | undefined;
        let podmanMemory: string | undefined;
        let podmanPidsLimit: number | undefined;
        let fallbackNote = "";

        if (effectiveSandbox === "podman") {
            const baseImage = String(getSetting(resolvedCwd, "coms_peer_sandbox_base_image") || "");
            let imgRes: Awaited<ReturnType<typeof resolvePodmanImageFn>>;
            try {
                imgRes = await resolvePodmanImageFn({
                    baseImage: baseImage || undefined,
                    // An image from before `codex` was part of it cannot run this peer.
                    fallbackLabel: params.provider?.trim() === "codex-acp" ? "pi-peer.codex=1" : undefined,
                });
            } catch (err: unknown) {
                releaseSpawnSlot();
                const error = err instanceof Error ? err.message : String(err);
                log.warn("coms_peer_spawn_podman_error", { cname: params.cname, error });
                return { ok: false, pid: null, message: `coms peer spawn (podman): ${error}` };
            }
            if (imgRes.action === "error") {
                releaseSpawnSlot();
                log.warn("coms_peer_spawn_podman_error", { cname: params.cname, error: imgRes.error });
                return { ok: false, pid: null, message: `coms peer spawn (podman): ${imgRes.error}` };
            }
            if (imgRes.action === "building") {
                if (params.signal?.aborted) return cancelledBeforeLaunch();
                releaseSpawnSlot();
                waitForImage({ ...params, project: resolvedProject, cwd: resolvedCwd });
                trackPodmanBuildProgress(liveCtx, imgRes.targetTag, imgRes.logPath);
                log.info("coms_peer_spawn_podman_building", { cname: params.cname, targetTag: imgRes.targetTag, logPath: imgRes.logPath });
                return {
                    ok: true,
                    pid: null,
                    building: true,
                    message: `🐳 Building rootless Podman peer image (${imgRes.targetTag}) in background — first build takes ~5–10 min. "${params.cname}" starts by itself when the image is ready, and you are told if that fails: do not wait, poll or spawn it again. coms_peer_kill cancels it. Log: ${imgRes.logPath}. The user can change coms_peer_sandbox via /pi-config-settings.`,
                };
            }
            if (imgRes.action !== "run" || !imgRes.imageTag) {
                releaseSpawnSlot();
                log.warn("coms_peer_spawn_podman_error", { cname: params.cname, error: "Podman image resolution returned no runnable image tag" });
                return { ok: false, pid: null, message: "coms peer spawn (podman): Podman image resolution returned no runnable image tag." };
            }
            podmanImage = imgRes.imageTag;
            podmanCpus = Number(getSetting(resolvedCwd, "coms_peer_sandbox_cpus")) || 4;
            podmanMemory = String(getSetting(resolvedCwd, "coms_peer_sandbox_memory") || "4g");
            podmanPidsLimit = Number(getSetting(resolvedCwd, "coms_peer_sandbox_pids_limit")) || 512;
            if (imgRes.usingFallback) {
                trackPodmanBuildProgress(liveCtx, imgRes.targetTag, imgRes.logPath);
                fallbackNote = ` (booted immediately on cached ${imgRes.imageTag} while ${imgRes.targetTag} builds in background)`;
            }
            if (params.signal?.aborted) return cancelledBeforeLaunch();
        }

        const plan = buildPeerSpawn(supervisor, {
            cname: params.cname,
            purpose: params.purpose,
            project: resolvedProject,
            cwd: resolvedCwd,
            session: params.session,
            provider: params.provider,
            model: params.model,
            ...(effectiveSandbox === "podman" ? {
                sandbox: "podman" as const,
                image: podmanImage,
                cpus: podmanCpus,
                memory: podmanMemory,
                pidsLimit: podmanPidsLimit,
            } : {}),
        }, log);
        if (!plan.ok) {
            releaseSpawnSlot();
            log.warn("coms_peer_spawn_rejected", { message: plan.message });
            return { ok: false, pid: null, message: plan.message };
        }
        const shouldWakeOnJoin = params.wakeOnJoin !== false && trimmedName.length > 0;
        let pendingSpawnToken: symbol | null = null;
        /** True when the peer has not joined until now. */
        const clearPendingSpawn = (): boolean => {
            if (pendingSpawnToken === null) return false;
            const token = pendingSpawnToken;
            pendingSpawnToken = null;
            return runtime.clearPendingSpawnedPeer(resolvedProject, trimmedName, token);
        };
        try {
            const env = withPropagatedPiAgentDirEnv(process.env);
            const configuredComsDir = getRegistry().comsDir;
            if (configuredComsDir) env.PI_COMS_DIR = configuredComsDir;
            // Propagate spawning session's PiDash sessionId (`${pid}:${cwd}`) so PiDash can
            // nest same-project supervised peers directly beneath their parent LLM (#1527).
            const parentCwd = liveCtx?.cwd || process.cwd();
            env.PI_COMS_PARENT_SESSION_ID = `${process.pid}:${parentCwd}`;
            // Propagate parent Pi session UUID so native & Podman peer metadata links usage
            // sessions back to the owning main LLM session (#1778).
            const parentPiSessionId = (
                liveCtx?.sessionManager?.getSessionId?.() ||
                process.env.__PI_CONFIG_SESSION_ID ||
                ""
            ).trim();
            if (parentPiSessionId) {
                env.__PI_CONFIG_SESSION_ID = parentPiSessionId;
            }
            // Propagate effective outside_cwd_access policy so spawned host peers cannot drop
            // parent workspace restrictions by spawning inside a nested repo (#1732).
            const parentBoundaryMode = resolveEffectiveOutsideCwdAccess(parentCwd);
            if (parentBoundaryMode !== "allow") {
                env.PI_CWD_BOUNDARY_MODE = parentBoundaryMode;
                env.PI_CWD_BOUNDARY_ROOT = parentCwd;
            }
            if (shouldWakeOnJoin) {
                const spawnInstanceId = randomUUID();
                env.PI_COMS_SPAWN_INSTANCE_ID = spawnInstanceId;
                pendingSpawnToken = runtime.markPendingSpawnedPeer(resolvedProject, trimmedName, { instanceId: spawnInstanceId });
            }
            const child = spawnProcessFn(plan.command[0]!, plan.command.slice(1), { detached: true, stdio: "ignore", env });
            const clearedWaitEntry = peerSlotWaitlist.markSpawnSucceeded(trimmedName, resolvedProject);
            child.on("error", (error: unknown) => {
                releaseSpawnSlot();
                clearPendingSpawn();
                params.onSpawnFailure?.();
                void (async () => {
                    if (clearedWaitEntry) {
                        const cap = await checkPeerSlotCapacity();
                        const stillUnavailable = cap.checkTarget
                            ? !cap.checkTarget(clearedWaitEntry.machine).available
                            : !cap.available;
                        if (stillUnavailable) {
                            peerSlotWaitlist.tagWaiting(clearedWaitEntry);
                            return;
                        }
                    }
                    peerSlotWaitlist.scheduleCheck("child_error");
                })();
                log.error("coms_peer_spawn_async_error", { cname: params.cname, error: error instanceof Error ? error.message : String(error) });
            });
            child.on("exit", () => {
                releaseSpawnSlot();
                if (clearPendingSpawn()) {
                    log.error("coms_peer_ended_before_joining", { cname: params.cname, project: resolvedProject });
                    reportPeerProblem(`Peer "${trimmedName}" ended before it joined. The reason is in ~/.pi/logs/coms-peers/${trimmedName}@${resolvedProject}.log`);
                }
                params.onSpawnFailure?.();
                peerSlotWaitlist.scheduleCheck("child_exit");
            });
            child.unref();
            log.info("coms_peer_spawned", {
                cname: params.cname,
                pid: child.pid ?? null,
                sandbox: effectiveSandbox,
                provider: params.provider ?? null,
                model: params.model ?? null,
                args: plan.command.slice(2).join(" "),
            });
            const sandboxLabel = effectiveSandbox === "podman" ? " [rootless Podman sandbox]" : "";
            const modelLabel = params.provider && params.model
                ? ` (${params.provider}/${params.model})`
                : (params.model ? ` (${params.model})` : "");
            return {
                ok: true,
                pid: child.pid ?? null,
                message: `Started supervisor for peer "${params.cname}"${modelLabel}${sandboxLabel} (pid ${child.pid ?? "?"})${fallbackNote}. The peer registers in ~20-30s — check coms_peers; if it never appears, read ~/.pi/logs/coms-peers/${params.cname}@${resolvedProject}.log`,
            };
        } catch (error: unknown) {
            releaseSpawnSlot();
            clearPendingSpawn();
            params.onSpawnFailure?.();
            const message = error instanceof Error ? error.message : String(error);
            log.error("coms_peer_spawn_failed", { cname: params.cname, error: message });
            return { ok: false, pid: null, message: `coms peer spawn failed: ${message}` };
        }
    };

    const executeKillPlan = (
        params: { name?: string; project?: string; all?: boolean },
        hubRows: RegistryRow[] | null | undefined,
        orphans: readonly DiscoveredOrphanPeer[],
        skipKeys?: ReadonlySet<string>,
    ): { text: string; killed: number; killedEntries: KillPlanEntry[]; pendingRemoteKills?: Promise<void> } => {
        const records = readSupervisionRecords();
        const rows = attachCreatedBy(hubRows ?? cachedHubRows, records);
        const filteredOrphans = skipKeys && skipKeys.size > 0
            ? orphans.filter((o) => !skipKeys.has(`${o.project}::${o.name}`))
            : orphans;
        const plan = planPeerKills({
            rows,
            supervisedKeys: supervisedPeerKeys(records),
            records,
            request: params,
            isAlive: (row) => isRegistryRowAlive(row),
            orphans: filteredOrphans,
            skipKeys,
            logger: log,
        });
        const cancelled = cancelWaitingPeers((peer) =>
            Boolean(params.all) || (peer.cname?.trim() === params.name && (!params.project || peer.project === params.project)));
        const ambiguous = plan.filter((entry) => entry.reason === "ambiguous");
        if (ambiguous.length > 1) {
            return { text: `"${params.name}" exists in ${ambiguous.map((e) => e.project).join(", ")} — pass project to choose.`, killed: 0, killedEntries: [] };
        }
        if (plan.length === 0 && cancelled.length > 0) {
            return { text: `Cancelled the start of ${cancelled.map((peer) => `"${peer.cname}"`).join(", ")}, which waited for the peer image.`, killed: 0, killedEntries: [] };
        }
        if (plan.length === 0) {
            return { text: params.name ? `No peer matches "${params.name}"${params.project ? ` in ${params.project}` : ""}.` : "Nothing to kill.", killed: 0, killedEntries: [] };
        }
        for (const entry of plan.filter((e) => e.reason !== "supervisor" && e.reason !== "peer" && e.reason !== "remote")) {
            log.debug("coms_peer_kill_skipped", { name: entry.name, project: entry.project, reason: entry.reason });
        }
        const markKilled = (entry: KillPlanEntry): void => {
            // A peer that is killed while it starts did not fail.
            runtime.clearPendingSpawnedPeer(entry.project, entry.name);
            runtime.markPeerKilled({ name: entry.name, project: entry.project });
        };
        const killed: string[] = [];
        const killedEntries: KillPlanEntry[] = [];
        const remoteKillPromises: Promise<void>[] = [];
        const killCwd = liveCtx?.cwd || process.cwd();
        const configuredMachines = readConfiguredRemoteMachines(killCwd);
        const rawGlobalMachines = getCachedSettingsLayers(killCwd).global.remote_machines;
        const hubConn = resolveWsHubConnection({
            wsHubUrl: options.wsHubUrl,
            wsHubToken: options.wsHubToken,
        });
        const localHubHttpBaseUrl = hubConn?.httpBaseUrl ?? null;
        for (const entry of plan) {
            if (entry.remote === true && entry.machine) {
                const liveRow = rows.find((r) => r.name === entry.name && r.project === entry.project);
                if (liveRow) persistPeerSessionForRevive(liveRow);
                const machineRec: RemoteMachineTeardownTarget | undefined =
                    (Array.isArray(configuredMachines)
                        ? configuredMachines.find((m) => m.alias === entry.machine)
                        : undefined) ?? findRemoteMachineForTeardown(rawGlobalMachines, entry.machine);
                const activeHub = runtime.getWsHubClient();
                const remoteWork = runRemotePeerKill({
                    entry,
                    machineRec,
                    liveRow,
                    activeHub,
                    localHubHttpBaseUrl,
                    wsHubToken: hubConn?.token ?? options.wsHubToken ?? null,
                    onSupervisionStopped: ({ name, project, stoppedAt }) => {
                        markCachedSupervisionStopped(name, project, stoppedAt);
                    },
                    logger: log,
                });
                remoteKillPromises.push(remoteWork);
                markKilled(entry);
                killedEntries.push(entry);
                killed.push(
                    entry.container
                        ? `${entry.name}·${entry.project} (${entry.machine}:${entry.container})`
                        : `${entry.name}·${entry.project} (${entry.machine})`,
                );
                log.info("coms_peer_kill_remote", {
                    name: entry.name,
                    project: entry.project,
                    machine: entry.machine,
                    rexBlockId: entry.rexBlockId ?? null,
                    remotePid: entry.remotePid ?? null,
                    container: entry.container ?? null,
                });
                continue;
            }
            if (entry.signalPid === null && !entry.container) continue;
            const liveRow = rows.find((r) => r.name === entry.name && r.project === entry.project);
            if (liveRow) persistPeerSessionForRevive(liveRow);
            if (executePeerKillEntry(entry, options.killDeps)) {
                markKilled(entry);
                void releaseSpawnSlotOnHub({ name: entry.name, project: entry.project });
                killedEntries.push(entry);
                killed.push(entry.container ? `${entry.name}·${entry.project} (${entry.container})` : `${entry.name}·${entry.project}`);
                log.info("coms_peer_kill", {
                    name: entry.name,
                    project: entry.project,
                    pid: entry.signalPid,
                    container: entry.container ?? null,
                    via: entry.reason,
                });
            }
        }
        if (killed.length === 0) return { text: "Nothing to kill: no supervised peer matched (see logs for why).", killed: 0, killedEntries: [] };
        void peerSlotWaitlist.checkNow("peer_kill");
        peerSlotWaitlist.scheduleCheck("peer_kill_settle");
        return {
            text: `Stopped: ${killed.join(", ")}`,
            killed: killed.length,
            killedEntries,
            ...(remoteKillPromises.length > 0 ? { pendingRemoteKills: Promise.all(remoteKillPromises).then(() => undefined) } : {}),
        };
    };

    const killPeersAsync = async (
        params: { name?: string; project?: string; all?: boolean },
        hubRows?: RegistryRow[] | null,
        skipKeys?: ReadonlySet<string>,
    ): Promise<{ text: string; killed: number; killedEntries: KillPlanEntry[]; pendingRemoteKills?: Promise<void> }> => {
        const records = readSupervisionRecords();
        const rows = attachCreatedBy(hubRows ?? cachedHubRows, records);
        // Fast path: if a single named peer inside an explicit project already matched as a live
        // killable peer in pi-ws-server, skip host/Podman orphan scanning completely (#1921).
        const explicitProject = (params.project ?? "").trim();
        const canSkipOrphanScan =
            params.all !== true &&
            Boolean((params.name ?? "").trim()) &&
            Boolean(explicitProject) &&
            explicitProject !== "*" &&
            planPeerKills({
                rows,
                supervisedKeys: supervisedPeerKeys(records),
                records,
                request: params,
                isAlive: (row) => isRegistryRowAlive(row),
                skipKeys,
            }).some((e) => e.reason === "supervisor" || e.reason === "peer" || e.reason === "remote");

        const comsDir = getRegistry().comsDir;
        const orphans = canSkipOrphanScan
            ? []
            : await (options.discoverOrphanPeers
                ? options.discoverOrphanPeers({ records, comsDir, request: params })
                : discoverOrphanPeers({ records, comsDir, request: params }));
        return executeKillPlan(params, hubRows, orphans, skipKeys);
    };

    try {
        pi.registerTool({
            name: "coms_peers",
            label: "coms peers",
            exposure: "codemode",
            namespace: TOOL_NAMESPACES.coms,
            annotations: READ_ONLY_LOCAL_ANNOTATIONS,
            description: "List live peers with full status (name, project, session_id, purpose, model, busy/idle, queue depth, live context %, pid, container/host runtime, cwd). Defaults to this project; pass project:\"*\" for all, name to filter to one peer, or include_explicit=true to include --explicit agents. Works even when coms is inactive. Address peers in coms_send by name (this project preferred; cross-project fallback) or by session_id returned here.",
            parameters: Type.Object({
                project: Type.Optional(Type.String({ description: "Project namespace, or \"*\" for all (default: this project)" })),
                name: Type.Optional(Type.String({ description: "Filter to this peer name" })),
                include_explicit: Type.Optional(Type.Boolean({ description: "Include agents launched with --explicit. Default false." })),
            }),
            async execute(_id: string, params: any) {
                runtime.pruneDeadPeerCards();
                const rawProj = typeof params?.project === "string" ? params.project : undefined;
                const scope = resolvePeerScope(rawProj, ownProject());
                // Preserve non-empty explicit project namespaces verbatim if they contain only leading/trailing spaces (#1748).
                const effectiveProject = !scope.everyProject && rawProj && rawProj.length > 0 && rawProj.trim() !== "*" && rawProj.trim().toLowerCase() !== "all"
                    ? rawProj
                    : scope.project ?? undefined;
                const includeExplicit = params?.include_explicit === true;
                log.debug("coms_peers_scope", { project: effectiveProject ?? null, everyProject: scope.everyProject, include_explicit: includeExplicit });
                const hubRows = await fetchHubRows(effectiveProject, { throwOnAuthError: true });
                if (hubRows === null) {
                    throw new Error(`pi-ws-server is not running — ${hubHint()}`);
                }
                const { rows, text } = queryLivePeers(
                    { project: effectiveProject, name: params?.name, includeExplicit },
                    hubRows,
                );
                const peers = rows.map((row) => ({
                    name: row.name,
                    project: row.project,
                    session_id: row.comsSessionId ?? null,
                    purpose: row.purpose,
                    provider: row.provider ?? null,
                    model: row.model ?? "",
                    busy: isPeerBusy(row),
                    queue_depth: row.queueDepth ?? 0,
                    context_used_pct: row.contextUsedPct,
                    pid: row.hostPid ?? row.pid,
                    container: row.container ?? null,
                    cwd: row.cwd,
                    workload: row.workload ?? null,
                    explicit: row.explicit === true,
                }));
                return {
                    content: [{ type: "text" as const, text }],
                    details: { peers, project: effectiveProject ?? "*" },
                };
            },
        });
        if (!isHeadlessChildSession()) {
            pi.registerTool({
                name: "coms_peer_spawn",
                label: "coms peer spawn",
                exposure: "codemode",
                namespace: TOOL_NAMESPACES.coms,
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
                description: "Spawn a supervised `pi --coms` peer process. Pass optional `model` ('provider/model-id' or bare 'model-id'; call list_models to discover available pairs) to launch the peer on a specific model without mutating settings.json. Runtime isolation is controlled exclusively by the global `coms_peer_sandbox` setting ('off' default = native host process, 'podman' = isolated rootless Podman container with `coms_peer_sandbox_{cpus,memory,pids_limit}`) and cannot be overridden per spawn. Never pre-check or self-cap — when you need a peer, call coms_peer_spawn directly; the runtime enforces the configured coms_max_concurrent_peers limit automatically in code (0 = unlimited), blocks with an error if full, tags this session as waiting, and automatically notifies you when a peer slot opens. Registers in ~20-30s. Stop it with coms_peer_kill when done.",
                prepareArguments: tolerantArgs({ aliases: { cname: ["name"] } }),
                parameters: Type.Object({
                    cname: Type.String({ description: "Peer name (letters, digits, dot, dash, underscore)" }),
                    purpose: Type.Optional(Type.String({ description: "One-line peer purpose" })),
                    project: Type.Optional(Type.String({ description: "Project namespace (default: this project)" })),
                    cwd: Type.Optional(Type.String({ description: "Working directory (default: this cwd)" })),
                    model: Type.Optional(Type.String({ description: "Optional model override as 'provider/model-id' or bare 'model-id' (validated against the model registry; call list_models first). Bare model-id inherits the caller's active provider when available, else unique match." })),
                    machine: Type.Optional(Type.String({ description: "Optional configured remote machine alias from global remote_machines (spawns peer remotely via Rex with lease watchdog)." })),
                }),
                async execute(_id: string, params: any, signal?: AbortSignal, _onUpdate?: any, ctx?: any) {
                    if (isHeadlessChildSession()) {
                        log.warn("coms_peer_spawn_supervised_peer_blocked", { cname: params?.cname ?? null });
                        return {
                            content: [{ type: "text" as const, text: "Refused: coms_peer_spawn is blocked inside supervised COMS peers and subagent children. Ask the host orchestrator to spawn peers." }],
                            details: { ok: false, pid: null as number | null, blocked: true } as { ok: boolean; pid: number | null; blocked?: boolean; building?: boolean },
                            isError: true,
                        };
                    }
                    const useCtx = ctx ?? liveCtx;
                    const modelRes = resolvePeerModelOverride(params?.model, useCtx);
                    if (!modelRes.ok) {
                        log.warn("coms_peer_spawn_invalid_model", { cname: params?.cname ?? null, model: params?.model ?? null, message: modelRes.message });
                        return {
                            content: [{ type: "text" as const, text: modelRes.message }],
                            details: { ok: false, pid: null as number | null } as { ok: boolean; pid: number | null; blocked?: boolean; building?: boolean },
                            isError: true,
                        };
                    }
                    const res = await spawnSupervisedPeer({
                        cname: params?.cname,
                        purpose: params?.purpose,
                        project: params?.project ?? ownProject(),
                        cwd: params?.cwd ?? (useCtx?.cwd || process.cwd()),
                        provider: modelRes.provider,
                        model: modelRes.model,
                        sandbox: params?.sandbox,
                        machine: params?.machine,
                        tagWaitlistOnCap: true,
                        waitlistSessionId: resolveWaiterSessionId(useCtx),
                        ...(signal ? { signal } : {}),
                    });
                    return {
                        content: [{ type: "text" as const, text: res.message }],
                        details: { ok: res.ok, pid: res.pid, ...(res.ok && res.building ? { building: true } : {}) } as { ok: boolean; pid: number | null; blocked?: boolean; building?: boolean },
                        ...(!res.ok ? { isError: true } : {}),
                    };
                },
            });
            pi.registerTool({
                name: "coms_peer_kill",
                label: "coms peer kill",
                exposure: "codemode",
                namespace: TOOL_NAMESPACES.coms,
                annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
                description: "Stop a running supervised peer by name (pass project if ambiguous), or all:true for all peers in scope.",
                parameters: Type.Object({
                    name: Type.Optional(Type.String({ description: "Peer name to stop" })),
                    project: Type.Optional(Type.String({ description: "Project namespace when name is ambiguous" })),
                    all: Type.Optional(Type.Boolean({ description: "Stop all running peers in scope" })),
                }),
                async execute(_id: string, params: any) {
                    if (isHeadlessChildSession()) {
                        log.warn("coms_peer_kill_supervised_peer_blocked", { name: params?.name ?? null, all: Boolean(params?.all) });
                        return {
                            content: [{ type: "text" as const, text: "Refused: coms_peer_kill is blocked inside supervised COMS peers and subagent children. Ask the host orchestrator to stop peers." }],
                            details: { ok: false, killed: 0, blocked: true } as { ok: boolean; killed: number; blocked?: boolean },
                            isError: true,
                        };
                    }
                    const scope = resolveKillScope({ name: params?.name, project: params?.project, all: params?.all }, ownProject(), log);
                    if (scope.refused) return { content: [{ type: "text" as const, text: scope.refused }], details: { ok: false, killed: 0 } as { ok: boolean; killed: number; blocked?: boolean } };
                    const hubRows = await fetchHubRows(scope.project ?? undefined);
                    const result = await killPeersAsync(scope, hubRows);
                    if (result.pendingRemoteKills) await result.pendingRemoteKills;
                    if (result.killedEntries.length > 0) {
                        await revokePeerWsTokens(result.killedEntries, {
                            wsHubUrl: options.wsHubUrl,
                            wsHubToken: options.wsHubToken,
                        });
                    }
                    return { content: [{ type: "text" as const, text: result.text }], details: { ok: result.killed > 0, killed: result.killed } as { ok: boolean; killed: number; blocked?: boolean } };
                },
            });
            pi.registerTool({
                name: "coms_peer_reload",
                label: "coms peer reload",
                exposure: "codemode",
                namespace: TOOL_NAMESPACES.coms,
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
                description: "Reload one or all connected COMS peers (and optionally interactive Pi sessions via include_sessions:true) over pi-ws-server. Defaults to this project; pass project:\"*\" for all projects. Excludes the caller session by default unless self:true (pass self:true alone to reload only this session). Busy peers queue the reload until idle unless force:true. When self:true queues a reload of THIS session until idle, you MUST end your turn immediately (subsequent tool calls in the same turn are blocked) so the reload executes before more work; you will be resumed automatically on the new runtime.",
                parameters: Type.Object({
                    name: Type.Optional(Type.String({ description: "Peer name (cname) to reload" })),
                    all: Type.Optional(Type.Boolean({ description: "Reload all connected peers in scope" })),
                    self: Type.Optional(Type.Boolean({ description: "Also reload this caller session (or only self when name and all are omitted; default false). Queues until idle — end your turn immediately so reload runs; you will be resumed automatically on the new runtime." })),
                    project: Type.Optional(Type.String({ description: "Project namespace filter, or \"*\" for all projects (default: this project)" })),
                    include_sessions: Type.Optional(Type.Boolean({ description: "When all:true, also reload interactive non-peer Pi sessions (default false)" })),
                    force: Type.Optional(Type.Boolean({ description: "Force immediate reload even if target is mid-turn (default false)" })),
                }),
                async execute(_id: string, params: any, _signal?: any, _onUpdate?: any, ctx?: any) {
                    if (isHeadlessChildSession()) {
                        log.warn("coms_peer_reload_supervised_peer_blocked", { name: params?.name ?? null, all: Boolean(params?.all), self: Boolean(params?.self) });
                        return {
                            content: [{ type: "text" as const, text: "Refused: coms_peer_reload is blocked inside supervised COMS peers and subagent children. Ask the host orchestrator to reload peers." }],
                            details: { ok: false, results: [], blocked: true } as { ok: boolean; results: SessionReloadResultItem[]; blocked?: boolean; selfQueued?: boolean },
                            isError: true,
                        };
                    }
                    const res = await reloadPeersViaWsHub(
                        {
                            name: params?.name,
                            all: params?.all === true,
                            self: params?.self === true,
                            project: params?.project,
                            includeSessions: params?.include_sessions === true,
                            force: params?.force === true,
                            agentInitiated: true,
                        },
                        ctx ?? liveCtx,
                    );
                    return {
                        content: [{ type: "text" as const, text: res.text }],
                        details: {
                            ok: res.ok,
                            results: res.results,
                            ...(res.selfQueued ? { selfQueued: true } : {}),
                        } as { ok: boolean; results: SessionReloadResultItem[]; blocked?: boolean; selfQueued?: boolean },
                        ...(!res.ok ? { isError: true } : {}),
                    };
                },
            });
        }
    } catch (e: unknown) {
        log.warn("registering coms_peers/coms_peer_kill failed", e instanceof Error ? e.message : String(e));
    }

    // Trigger non-blocking background Podman image pre-warm when user enables coms_peer_sandbox="podman",
    // and re-check the peer-slot waitlist immediately when coms_max_concurrent_peers changes (#1832).
    const ensureSettingsChangedRegistration = (): void => {
        if (settingsChangedUnsubscribe) return;
        try {
            const unsubs: Array<() => void> = [];
            const unsub = pi.events?.on?.("orchestrator:settings-changed", (data: unknown) => {
                const evt = data as { key?: string; cwd?: string } | null;
                if (evt?.key === "coms_peer_sandbox" || evt?.key === "coms_peer_sandbox_base_image") {
                    maybePrewarmPodmanPeerImage(evt.cwd || liveCtx?.cwd || process.cwd(), liveCtx);
                }
                if (
                    evt?.key === "coms_max_concurrent_peers" ||
                    evt?.key === "coms_peer_placement_preference" ||
                    evt?.key === "remote_machines_enabled" ||
                    evt?.key === "remote_machines"
                ) {
                    if (evt.cwd) waitlistCwd = evt.cwd;
                    void peerSlotWaitlist.checkNow("settings_changed");
                    schedulePidashComsSnapshot();
                }
                if (evt?.key === "coms_dir") {
                    schedulePidashComsSnapshot();
                }
            });
            if (typeof unsub === "function") unsubs.push(unsub);
            const openMachinesUnsub = pi.events?.on?.("coms:open-machines-overlay", (raw: unknown) => {
                const req = raw as OpenRemoteMachinesEventPayload | null;
                if (!req || typeof req !== "object" || !req.ctx) return;
                if (req.embed) {
                    const cwd = req.ctx?.cwd || liveCtx?.cwd || process.cwd();
                    if (!isRemoteMachinesEnabled(cwd)) {
                        req.handled = true;
                        req.error = REMOTE_MACHINES_DISABLED_HINT;
                        req.errorLevel = "warning";
                        return;
                    }
                    const tuiAuth = authorizeInteractiveTuiSettingsMutation(req.ctx, "coms-machines");
                    if (!tuiAuth.ok) {
                        req.handled = true;
                        req.error = tuiAuth.error;
                        req.errorLevel = "error";
                        return;
                    }
                    const deps = buildComsMachinesOverlayDeps(req.ctx, cwd, tuiAuth.proof);
                    req.component = createComsMachinesComponent(
                        req.embed.tui,
                        req.embed.theme,
                        req.embed.keybindings,
                        deps,
                        {
                            onClose: req.embed.onClose,
                            onMutated: req.embed.onMutated,
                            embedded: true,
                            autoImportOnOpen: true,
                        },
                    );
                    req.handled = true;
                    return;
                }
                req.handled = true;
                req.done = comsMachinesCmdHandler("", req.ctx);
            });
            if (typeof openMachinesUnsub === "function") unsubs.push(openMachinesUnsub);
            if (unsubs.length > 0) {
                settingsChangedUnsubscribe = () => {
                    for (const u of unsubs) {
                        try { u(); } catch { /* ignore */ }
                    }
                };
            }
        } catch { /* ignore */ }
    };
    ensureSettingsChangedRegistration();

    // Single pidash command registration for /coms.
    ensurePidashRegistration();

    return { runtime, getRegistry, revivePeer };
}
