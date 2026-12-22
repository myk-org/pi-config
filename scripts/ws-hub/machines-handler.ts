/**
 * Pluggable domain handler for `pi-ws-server`: remote machine pool (`machines` domain).
 *
 * Handles:
 * - Constant-time SHA-256 bearer-token authentication + optional source-IP verification
 * - Read-only `GET /api/machines` (redacting `tokenHash` always and `identityFile` for remote callers)
 * - Hub RPCs: `machines.list`, `machines.probe`, and trusted-caller-gated `machines.add`,
 *   `machines.update`, `machines.remove`, `machines.rotate_token`
 *
 * Zero `@earendil-works/*` or `typebox` runtime imports.
 */

import * as dns from "node:dns";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as net from "node:net";
import {
  REMOTE_MACHINES_DISABLED_HINT,
  clearSettingsCache,
  ensurePiWsHubToken,
  getPiWsHubToken,
  getSetting,
  isRemoteMachinesEnabled,
} from "../../extensions/orchestrator/project-settings.ts";
import {
  authorizeWsHubSettingsMutation,
  buildSettingsRpcSessionBinding,
  buildSettingsRpcTargetBinding,
  mutateSetting,
  type SettingsMutationProof,
} from "../../extensions/orchestrator/settings-authority.ts";
import { isAllowedDaemonOrigin } from "../../extensions/shared/lan-host.ts";
import { createLogger } from "../../extensions/shared/logger.ts";
import { MIN_PI_VERSION } from "../../extensions/shared/pi-version.ts";
import {
  resolveTargetPeerImageAsync,
  tryResolveTargetPeerImageSync,
  type TargetPeerImage,
} from "../../extensions/shared/podman-image-target.ts";
import {
  DEFAULT_REMOTE_MAX_PEERS,
  DEFAULT_SSH_PORT,
  buildRemoteMachineImageStatusView,
  clearDismissedRexHosts,
  computePeerPoolCapacity,
  formatUnsupportedRemoteBackendError,
  isDismissedRexHost,
  mintRemoteMachineToken,
  normalizePeerPlacementPreference,
  normalizeRemoteMachineEntry,
  normalizeRemoteMachinesList,
  normalizeRexImportMaxPeersOptions,
  readDismissedRexHosts,
  readRemoteMachineImageStatuses,
  recordDismissedRexHost,
  redactRemoteMachine,
  resolveHubProbeUrlForRemote,
  resolveRexImportMaxPeers,
  updateRemoteMachineImageStatus,
  validateRemoteMachineAlias,
  verifyMachineSourceIp,
  verifyMachineToken,
  verifyStaticHubToken as verifyStaticHubTokenDigest,
  type PeerPlacementPreference,
  type PeerPoolCapacityBreakdown,
  type PoolCapacitySide,
  type ProvisionRemoteHubConfigResult,
  type RedactedRemoteMachineRecord,
  type RemoteMachineImageStatus,
  type RemoteMachineProbeResult,
  type RemoteMachineRecord,
  type RemoteMachineRexStatus,
  type SyncRemotePodmanImageResult,
  type SyncRemoteRexResult,
} from "../../extensions/shared/remote-machines.ts";
import {
  annotateDiscoveredRexHosts,
  buildRexAttachPlan,
  discoverRemoteRexHosts,
  executeRexAttach,
  findMatchingRexRemoteHost,
  probeLocalRex,
  probeRemoteMachineViaRex,
  probeRexBothEnds,
  provisionRemoteHubConfigViaRex,
  removeRexHostEntry,
  rexBlockProcessStatus,
  rexCaptureBlock,
  syncRemotePodmanImageViaRex,
  syncRemoteRexViaRex,
  syncRexHostEntry,
  type DiscoverRemoteRexHostsResult,
  type RexBothEndsProbeResult,
  type RexDeps,
  type SyncRemoteRexOptions,
} from "../../extensions/shared/rex-remote.ts";
import {
  WS_HUB_MACHINES_CHANGED_EVENT,
  WS_HUB_MACHINES_REX_STATUS_UPDATED_EVENT,
  type WsHubRpcRequestMessage,
} from "../../extensions/shared/ws-hub-protocol.ts";
import type { WsHubDomainHandler, WsHubHttpContext, WsHubRpcContext } from "./hub.ts";
import type { SessionsDomainHandler } from "./sessions-handler.ts";

const log = createLogger("pi-ws-machines");

export interface MachineListEntry extends RedactedRemoteMachineRecord {
  activePeers: number;
  imageStatus?: RemoteMachineImageStatus;
  rexStatus?: RemoteMachineRexStatus;
}

export interface MachinesHandlerOptions {
  sessionsHandler?: SessionsDomainHandler;
  getHubBind?: () => string;
  getHubPort?: () => number;
  disconnectPeersByMachine?: (alias: string, reason?: string) => number;
  disconnectAllRemotePeers?: (reason?: string) => number;
  revokeTokensByMachine?: (alias: string) => number;
  revokeAllRemoteTokens?: () => number;
  /** Optional custom reader (tests). Defaults to global `remote_machines` setting. */
  loadMachines?: () => RemoteMachineRecord[];
  /** Optional custom writer (tests). Defaults to global `remote_machines` setting via `mutateSetting`. */
  saveMachines?: (
    machines: RemoteMachineRecord[],
    proof: SettingsMutationProof,
  ) => { ok: true } | { ok: false; error: string };
  /** Optional explicit daemon-internal settings auth secret override (tests). */
  settingsAuthSecret?: Buffer | string;
  /** Optional override for Rex machine probe (tests). */
  probeMachineFn?: (machine: RemoteMachineRecord, hubProbeUrl: string) => Promise<RemoteMachineProbeResult>;
  /** Optional override for Rex native remote Podman image sync/build (tests). */
  syncImageFn?: (machine: RemoteMachineRecord) => Promise<SyncRemotePodmanImageResult>;
  /** Optional override for Rex version sync (tests). */
  syncRexFn?: (machine: RemoteMachineRecord, opts?: SyncRemoteRexOptions) => Promise<SyncRemoteRexResult>;
  /** Optional override for both-ends Rex probe (tests). */
  probeRexBothEndsFn?: (machine: RemoteMachineRecord) => Promise<RexBothEndsProbeResult>;
  /** Optional override for resolving the target Podman peer image tag (tests). */
  resolveTargetImage?: () => TargetPeerImage | null;
  /** Optional custom path for persisted remote machine image sync/probe status (tests). */
  imageStatusPath?: string;
  /** Optional custom path for persisted dismissed Rex hosts list (tests). */
  rexDismissedPath?: string;
  /** Optional override for Rex hub config provisioning (tests). */
  provisionMachineFn?: (
    machine: RemoteMachineRecord,
    hubWsUrl: string,
    hubToken: string,
  ) => Promise<ProvisionRemoteHubConfigResult>;
  /** Optional custom reader/creator for the reusable static hub token (`pi_ws_hub_token`). */
  loadHubToken?: () => string;
  ensureHubToken?: () => string;
  /** Optional override for DNS host resolution when `verifySourceIp` is enabled (tests). */
  lookupHostIps?: (host: string) => Promise<string[]>;
  /** Optional feature-gate override (tests). Defaults to `remote_machines_enabled` setting. */
  isEnabled?: () => boolean;
  /** Authoritative per-machine active supervised peer counts from `comsHandler.getActivePeersByMachine()` (#1985). */
  getActivePeersByMachine?: () => Readonly<Record<string, number>>;
  /** Authoritative hub pool-capacity snapshot from `comsHandler.getPoolCapacity()` (#1970). */
  getPoolCapacity?: () => PeerPoolCapacityBreakdown;
  /** Optional injectable Rex runner/env deps (tests). */
  rexDeps?: RexDeps;
  /**
   * Control automatic local Rex host registry sync. Defaults to `true` in production and
   * fails closed (disabled) under `PI_TEST_ISOLATED=1` unless explicitly set to `true`
   * alongside an injected mock (`syncRexHostFn`/`removeRexHostFn` or `rexDeps.runRex`).
   */
  rexHostRegistrySync?: boolean;
  /** Optional override for local Rex host registry sync (tests). */
  syncRexHostFn?: (
    machine: RemoteMachineRecord,
    hostId?: string | null,
    opts?: { previousAlias?: string | null },
  ) => Promise<void | { ok?: boolean; renamedInPlace?: boolean }>;
  /** Optional override for local Rex host registry removal (tests). */
  removeRexHostFn?: (alias: string) => Promise<void>;
  /** Optional override for remote-only Rex host discovery (tests). */
  discoverRexHostsFn?: () => Promise<DiscoverRemoteRexHostsResult>;
  /** Optional override for `resolveTargetPeerImageAsync` when probing Podman machines via Rex (tests). */
  resolveTargetPeerImage?: typeof resolveTargetPeerImageAsync;
  /** Bounded deadline (ms) for auto-resyncing remote Rex config inside `machines.update` (default 18_000). */
  updateSyncTimeoutMs?: number;
}

export interface MachinesDomainHandler extends WsHubDomainHandler {
  readonly domain: "machines";
  isEnabled(): boolean;
  getMachines(): RemoteMachineRecord[];
  listMachines(opts?: { remoteCaller?: boolean }): MachineListEntry[];
  getHubToken(): string;
  ensureHubToken(): string;
  resolveHubWsUrl(): { ok: true; wsUrl: string } | { ok: false; error: string };
  findMatchingMachine(info: { remoteAddress?: string; hostname?: string }): RemoteMachineRecord | null;
  verifyStaticHubToken(
    rawToken: string,
    remoteAddress?: string,
  ): Promise<
    | { ok: true; matchedMachine: RemoteMachineRecord | null }
    | { ok: false; status: 401 | 403; error: string }
  >;
  verifyBearerToken(
    rawToken: string,
    remoteAddress?: string,
  ): Promise<{ ok: true; machine: RemoteMachineRecord } | { ok: false; status: 401 | 403; error: string }>;
  verifyMachineEnabledAndIp(
    alias: string,
    remoteAddress?: string,
  ): Promise<{ ok: true; machine: RemoteMachineRecord } | { ok: false; status: 403; error: string }>;
}

function makeRpcError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(payload, "utf8"),
  });
  res.end(payload);
}

const MAX_JSON_BODY_BYTES = 16 * 1024;

function readJsonBody(
  req: IncomingMessage,
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; status: number; error: string }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_JSON_BODY_BYTES) {
        settled = true;
        resolve({ ok: false, status: 413, error: "Request body too large" });
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({ ok: true, data: {} });
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          resolve({ ok: false, status: 400, error: "JSON body must be an object" });
          return;
        }
        resolve({ ok: true, data: parsed as Record<string, unknown> });
      } catch {
        resolve({ ok: false, status: 400, error: "Invalid JSON body" });
      }
    });
    req.on("error", () => {
      if (settled) return;
      settled = true;
      resolve({ ok: false, status: 400, error: "Failed to read request body" });
    });
  });
}

function defaultLoadPodmanBaseImage(): string | undefined {
  try {
    const raw = getSetting(process.cwd(), "coms_peer_sandbox_base_image");
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    return trimmed || undefined;
  } catch {
    return undefined;
  }
}

function defaultLoadMachines(): RemoteMachineRecord[] {
  clearSettingsCache();
  const raw = getSetting(process.cwd(), "remote_machines");
  const normalized = normalizeRemoteMachinesList(raw, { mode: "lenient" });
  return normalized.ok ? normalized.value : [];
}

function defaultSaveMachines(
  machines: RemoteMachineRecord[],
  proof: SettingsMutationProof,
): { ok: true } | { ok: false; error: string } {
  const res = mutateSetting(proof, process.cwd(), "global", "remote_machines", machines);
  if (!res.ok) {
    return { ok: false, error: res.error };
  }
  return { ok: true };
}

async function defaultLookupHostIps(host: string): Promise<string[]> {
  try {
    const records = await dns.promises.lookup(host, { all: true });
    return records.map((r) => r.address).filter(Boolean);
  } catch (err: any) {
    log.warn("remote_machine_dns_lookup_failed", {
      host,
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

export function createMachinesHandler(opts: MachinesHandlerOptions = {}): MachinesDomainHandler {
  const loadMachines = opts.loadMachines ?? defaultLoadMachines;
  const saveMachines = opts.saveMachines ?? defaultSaveMachines;
  const rexDeps: RexDeps = { logger: log, ...(opts.rexDeps ?? {}) };
  const resolveTargetImageTag = (): string | null => {
    if (opts.resolveTargetImage) {
      return opts.resolveTargetImage()?.tag ?? null;
    }
    const baseImage = defaultLoadPodmanBaseImage();
    return tryResolveTargetPeerImageSync({
      ...(baseImage ? { baseImage } : {}),
      minVersion: MIN_PI_VERSION,
    })?.tag ?? null;
  };
  const resolvePeerImageFn = opts.resolveTargetPeerImage ?? resolveTargetPeerImageAsync;
  const probeFn =
    opts.probeMachineFn ??
    (async (machine: RemoteMachineRecord, hubProbeUrl: string) => {
      if ((machine.backend as unknown) !== "podman") {
        return {
          ok: false,
          alias: machine.alias,
          backend: "podman" as const,
          rexOk: false,
          backendOk: false,
          reverseHubOk: false,
          hubProbeUrl,
          versions: {},
          errors: [formatUnsupportedRemoteBackendError(machine.alias, machine.backend)],
          latencyMs: 0,
        };
      }
      let podmanImage: string;
      try {
        const baseImage = defaultLoadPodmanBaseImage();
        const targetImg = await resolvePeerImageFn({
          ...(baseImage ? { baseImage } : {}),
          minVersion: MIN_PI_VERSION,
        });
        podmanImage = targetImg.tag;
      } catch (err: unknown) {
        const detail = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          alias: machine.alias,
          backend: "podman" as const,
          rexOk: false,
          backendOk: false,
          reverseHubOk: false,
          hubProbeUrl,
          versions: {},
          errors: [`Failed to resolve content-hashed Podman peer image for Rex probe on "${machine.alias}": ${detail}`],
          latencyMs: 0,
        };
      }
      return await probeRemoteMachineViaRex(machine, hubProbeUrl, {
        ...rexDeps,
        minPiVersion: MIN_PI_VERSION,
        podmanImage,
      });
    });
  const syncImageFn =
    opts.syncImageFn ??
    ((machine: RemoteMachineRecord) => {
      const baseImage = defaultLoadPodmanBaseImage();
      return syncRemotePodmanImageViaRex(machine, {
        ...rexDeps,
        minPiVersion: MIN_PI_VERSION,
        ...(baseImage ? { baseImage } : {}),
        resolveTargetImage: opts.resolveTargetPeerImage
          ? () => opts.resolveTargetPeerImage!({ ...(baseImage ? { baseImage } : {}), minVersion: MIN_PI_VERSION })
          : undefined,
      });
    });
  const syncRexFn =
    opts.syncRexFn ??
    ((machine: RemoteMachineRecord, syncOpts?: SyncRemoteRexOptions) =>
      syncRemoteRexViaRex(machine, syncOpts, rexDeps));
  const probeRexBothEndsFn =
    opts.probeRexBothEndsFn ??
    ((machine: RemoteMachineRecord) => probeRexBothEnds(machine, rexDeps));
  const provisionFn =
    opts.provisionMachineFn ??
    ((machine: RemoteMachineRecord, hubWsUrl: string, hubToken: string) =>
      provisionRemoteHubConfigViaRex(machine, hubWsUrl, hubToken, rexDeps));
  const hasInjectedRexRunner = typeof opts.rexDeps?.runRex === "function";
  const discoverRexHostsBestEffort = async (): Promise<DiscoverRemoteRexHostsResult> => {
    if (opts.discoverRexHostsFn) {
      return await opts.discoverRexHostsFn();
    }
    return await discoverRemoteRexHosts(rexDeps);
  };
  const discoverRexHostsForAddGuard = async (): Promise<DiscoverRemoteRexHostsResult | null> => {
    if (opts.discoverRexHostsFn) {
      return await opts.discoverRexHostsFn();
    }
    if (opts.rexHostRegistrySync === false) {
      return null;
    }
    if (process.env.PI_TEST_ISOLATED === "1" && (opts.rexHostRegistrySync !== true || !hasInjectedRexRunner)) {
      return null;
    }
    return await discoverRemoteRexHosts(rexDeps);
  };
  const syncRexHostBestEffort = async (
    machine: RemoteMachineRecord,
    syncOpts?: { hostId?: string | null; previousAlias?: string | null },
  ): Promise<{ ok: boolean; renamedInPlace: boolean }> => {
    if (machine.rexImported === true) {
      log.debug("remote_machine_rex_host_sync_skipped_imported", { alias: machine.alias });
      return { ok: true, renamedInPlace: false };
    }
    if (opts.rexHostRegistrySync === false) {
      log.debug("remote_machine_rex_host_sync_disabled", { alias: machine.alias });
      return { ok: true, renamedInPlace: false };
    }
    const hasExplicitMock = typeof opts.syncRexHostFn === "function" || hasInjectedRexRunner;
    if (process.env.PI_TEST_ISOLATED === "1" && (opts.rexHostRegistrySync !== true || !hasExplicitMock)) {
      log.debug("remote_machine_rex_host_sync_skipped_isolated", {
        alias: machine.alias,
        explicitOptIn: opts.rexHostRegistrySync === true,
        hasExplicitMock,
      });
      return { ok: true, renamedInPlace: false };
    }
    try {
      if (opts.syncRexHostFn) {
        const customRes = await opts.syncRexHostFn(
          machine,
          syncOpts?.hostId ?? null,
          syncOpts?.previousAlias ? { previousAlias: syncOpts.previousAlias } : undefined,
        );
        return {
          ok: customRes?.ok !== false,
          renamedInPlace: customRes?.renamedInPlace === true,
        };
      }
      const res = await syncRexHostEntry(machine, {
        ...rexDeps,
        ...(syncOpts?.hostId ? { hostId: syncOpts.hostId } : {}),
        ...(syncOpts?.previousAlias ? { previousAlias: syncOpts.previousAlias } : {}),
      });
      if (!res.ok) {
        log.warn("remote_machine_rex_host_sync_skipped", {
          alias: machine.alias,
          exitCode: res.exitCode,
          stderr: res.stderr.slice(0, 200),
        });
        return { ok: false, renamedInPlace: false };
      }
      return { ok: true, renamedInPlace: res.renamedInPlace };
    } catch (err: unknown) {
      log.warn("remote_machine_rex_host_sync_error", {
        alias: machine.alias,
        error: err instanceof Error ? err.message : String(err),
      });
      return { ok: false, renamedInPlace: false };
    }
  };
  const removeRexHostBestEffort = async (alias: string): Promise<void> => {
    if (opts.rexHostRegistrySync === false) {
      log.debug("remote_machine_rex_host_remove_disabled", { alias });
      return;
    }
    const hasExplicitMock = typeof opts.removeRexHostFn === "function" || hasInjectedRexRunner;
    if (process.env.PI_TEST_ISOLATED === "1" && (opts.rexHostRegistrySync !== true || !hasExplicitMock)) {
      log.debug("remote_machine_rex_host_remove_skipped_isolated", {
        alias,
        explicitOptIn: opts.rexHostRegistrySync === true,
        hasExplicitMock,
      });
      return;
    }
    try {
      if (opts.removeRexHostFn) {
        await opts.removeRexHostFn(alias);
        return;
      }
      const res = await removeRexHostEntry(alias, rexDeps);
      if (!res.ok) {
        log.warn("remote_machine_rex_host_remove_skipped", {
          alias,
          exitCode: res.exitCode,
          stderr: res.stderr.slice(0, 200),
        });
      }
    } catch (err: unknown) {
      log.warn("remote_machine_rex_host_remove_error", {
        alias,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
  let rexHostRegistryQueue: Promise<void> = Promise.resolve();
  const pendingRexPreviousAliasByAlias = new Map<string, string>();
  const clearPendingRexPreviousAliasMatching = (alias: string): void => {
    const lower = alias.trim().toLowerCase();
    for (const [key, retained] of pendingRexPreviousAliasByAlias.entries()) {
      if (retained.trim().toLowerCase() === lower) {
        pendingRexPreviousAliasByAlias.delete(key);
      }
    }
  };
  const reconcileRexHostUpdateBestEffort = (update: {
    previousAlias: string;
    nextAlias: string;
    hostId?: string | null;
  }): Promise<void> => {
    const task = rexHostRegistryQueue.then(async () => {
      const latestMachines = loadMachines();
      const latestTarget = latestMachines.find((m) => m.alias === update.nextAlias);
      const isRename = update.previousAlias !== update.nextAlias;
      const inheritedPrev = pendingRexPreviousAliasByAlias.get(update.previousAlias) ?? null;
      if (isRename) {
        pendingRexPreviousAliasByAlias.delete(update.previousAlias);
      }
      const candidatePrevAlias = isRename
        ? (inheritedPrev ?? update.previousAlias)
        : (pendingRexPreviousAliasByAlias.get(update.nextAlias) ?? null);
      const prevStillInUse =
        candidatePrevAlias !== null &&
        latestMachines.some((m) => m.alias.trim().toLowerCase() === candidatePrevAlias.trim().toLowerCase());
      const effectivePrevAlias =
        candidatePrevAlias &&
        !prevStillInUse &&
        candidatePrevAlias.trim().toLowerCase() !== update.nextAlias.trim().toLowerCase()
          ? candidatePrevAlias
          : null;
      let syncResult: { ok: boolean; renamedInPlace: boolean } | null = null;
      if (latestTarget) {
        syncResult = await syncRexHostBestEffort(latestTarget, {
          ...(update.hostId ? { hostId: update.hostId } : {}),
          ...(effectivePrevAlias
            ? { previousAlias: effectivePrevAlias }
            : isRename
              ? { previousAlias: update.previousAlias }
              : {}),
        });
      }
      if (syncResult && !syncResult.ok) {
        if (effectivePrevAlias) {
          pendingRexPreviousAliasByAlias.set(update.nextAlias, effectivePrevAlias);
          log.debug("remote_machine_rex_host_rename_retained", {
            alias: update.nextAlias,
            previousAlias: effectivePrevAlias,
          });
        }
        return;
      }
      pendingRexPreviousAliasByAlias.delete(update.nextAlias);
      if (effectivePrevAlias && syncResult?.renamedInPlace !== true && latestTarget?.rexImported !== true) {
        await removeRexHostBestEffort(effectivePrevAlias);
      }
    });
    rexHostRegistryQueue = task.catch(() => {});
    return task;
  };
  const loadHubTokenFn =
    opts.loadHubToken ??
    (() => {
      clearSettingsCache();
      return getPiWsHubToken(process.cwd());
    });
  const ensureHubTokenFn =
    opts.ensureHubToken ??
    (() => ensurePiWsHubToken(process.cwd()));
  const lookupIps = opts.lookupHostIps ?? defaultLookupHostIps;
  const isEnabledFn =
    opts.isEnabled ??
    (() => {
      clearSettingsCache();
      return isRemoteMachinesEnabled(process.cwd());
    });

  /**
   * Resolve live caller `REX_BLOCK` without relying on the detached hub daemon's stale `process.env.REX_BLOCK`:
   * 1. Explicit caller-supplied `explicitBlock` (e.g. from PiDash active session or TUI caller)
   * 2. Calling Pi session's registered `rexBlock` (via `sessionsHandler`)
   * 3. Any live local interactive Pi session's registered `rexBlock` (most recently connected)
   * 4. Explicit test-injected `opts.rexDeps?.env?.REX_BLOCK` (only when `opts.rexDeps?.env` was explicitly supplied)
   */
  function resolveLiveCallerRexBlock(optsArg?: { explicitBlock?: unknown; callerSessionId?: string | null }): string | null {
    if (optsArg && optsArg.explicitBlock !== undefined) {
      const s = typeof optsArg.explicitBlock === "string" ? optsArg.explicitBlock.trim() : "";
      return s && /^[A-Za-z0-9._:-]{1,128}$/.test(s) ? s : null;
    }
    if (optsArg?.callerSessionId && opts.sessionsHandler) {
      const caller = opts.sessionsHandler.getSession(optsArg.callerSessionId, { remoteCaller: false });
      if (caller && caller.remote !== true && !caller.supervised && caller.rexBlock) {
        return caller.rexBlock;
      }
    }
    if (opts.sessionsHandler) {
      const sessions = opts.sessionsHandler.getSessions({ remoteCaller: false });
      for (let i = sessions.length - 1; i >= 0; i--) {
        const s = sessions[i]!;
        if (s.remote !== true && !s.supervised && !s.subagentChild && s.rexBlock) {
          return s.rexBlock;
        }
      }
    }
    if (opts.rexDeps?.env && typeof opts.rexDeps.env.REX_BLOCK === "string") {
      const s = opts.rexDeps.env.REX_BLOCK.trim();
      return s && /^[A-Za-z0-9._:-]{1,128}$/.test(s) ? s : null;
    }
    return null;
  }

  function resolveHubWsUrl(): { ok: true; wsUrl: string } | { ok: false; error: string } {
    const bind = opts.getHubBind?.() ?? "127.0.0.1";
    const port = opts.getHubPort?.() ?? 19192;
    const probeTarget = resolveHubProbeUrlForRemote({ bind, port });
    if (!probeTarget.ok) return { ok: false, error: probeTarget.error };
    const wsUrl = probeTarget.probeUrl.replace(/^http(s?):\/\//i, "ws$1://").replace(/\/api\/health$/, "");
    return { ok: true, wsUrl };
  }

  async function provisionMachineWithHubConfig(
    machine: RemoteMachineRecord,
    token: string,
  ): Promise<ProvisionRemoteHubConfigResult> {
    const wsTarget = resolveHubWsUrl();
    if (!wsTarget.ok) {
      return { ok: false, error: wsTarget.error };
    }
    return await provisionFn(machine, wsTarget.wsUrl, token);
  }

  function findMatchingMachine(info: { remoteAddress?: string; hostname?: string }): RemoteMachineRecord | null {
    const machines = loadMachines();
    if (machines.length === 0) return null;
    if (info.remoteAddress) {
      for (const m of machines) {
        if (verifyMachineSourceIp(info.remoteAddress, m.host)) {
          return m;
        }
      }
    }
    const rawHost = typeof info.hostname === "string" ? info.hostname.trim().toLowerCase() : "";
    if (rawHost) {
      const shortHost = rawHost.split(".")[0] || rawHost;
      for (const m of machines) {
        const cfgHost = m.host.trim().toLowerCase().replace(/^\[|\]$/g, "");
        if (rawHost === m.alias.toLowerCase() || rawHost === cfgHost) {
          return m;
        }
        if (net.isIP(cfgHost) === 0) {
          const cfgShort = cfgHost.split(".")[0] || cfgHost;
          if (shortHost === cfgShort || shortHost === m.alias.toLowerCase()) {
            return m;
          }
        }
      }
    }
    return null;
  }

  async function verifyStaticHubToken(
    rawToken: string,
    remoteAddress?: string,
  ): Promise<
    | { ok: true; matchedMachine: RemoteMachineRecord | null }
    | { ok: false; status: 401 | 403; error: string }
  > {
    if (typeof rawToken !== "string" || rawToken.length === 0) {
      return { ok: false, status: 401, error: "Invalid or unauthorized bearer token" };
    }
    const expected = loadHubTokenFn();
    if (!expected || !verifyStaticHubTokenDigest(rawToken, expected)) {
      return { ok: false, status: 401, error: "Invalid or unauthorized bearer token" };
    }
    if (!isEnabledFn()) {
      log.warn("remote_machines_feature_disabled_auth", { kind: "static_hub_token" });
      return { ok: false, status: 403, error: REMOTE_MACHINES_DISABLED_HINT };
    }
    let matchedMachine: RemoteMachineRecord | null = null;
    if (remoteAddress) {
      const machines = loadMachines();
      for (const m of machines) {
        if (verifyMachineSourceIp(remoteAddress, m.host)) {
          matchedMachine = m;
          break;
        }
      }
      if (!matchedMachine) {
        for (const m of machines) {
          const trimmedHost = m.host.trim();
          const strippedHost =
            trimmedHost.startsWith("[") && trimmedHost.endsWith("]")
              ? trimmedHost.slice(1, -1)
              : trimmedHost;
          if (net.isIP(strippedHost) === 0) {
            const resolved = await lookupIps(strippedHost);
            if (verifyMachineSourceIp(remoteAddress, m.host, resolved)) {
              matchedMachine = m;
              break;
            }
          }
        }
      }
    }
    if (matchedMachine) {
      if (!matchedMachine.enabled) {
        log.warn("remote_machine_static_token_disabled", { alias: matchedMachine.alias });
        return { ok: false, status: 403, error: `Remote machine "${matchedMachine.alias}" is disabled` };
      }
      if (!(await checkSourceIp(matchedMachine, remoteAddress))) {
        log.warn("remote_machine_static_token_source_ip_mismatch", {
          alias: matchedMachine.alias,
          expectedHost: matchedMachine.host,
          remoteAddress: remoteAddress ?? null,
        });
        return {
          ok: false,
          status: 403,
          error: `Source IP mismatch for remote machine "${matchedMachine.alias}"`,
        };
      }
    }
    return { ok: true, matchedMachine };
  }

  function buildPoolCapacityPayload(enabled: boolean): {
    local: PoolCapacitySide;
    remote: PoolCapacitySide;
    total: PoolCapacitySide;
    placementPreference: PeerPlacementPreference;
  } {
    if (opts.getPoolCapacity) {
      const cap = opts.getPoolCapacity();
      return {
        local: cap.local,
        remote: cap.remote,
        total: cap.total,
        placementPreference: cap.placementPreference,
      };
    }
    const machines = loadMachines();
    let localMax = 5;
    try {
      const rawMax = Number(getSetting(process.cwd(), "coms_max_concurrent_peers"));
      if (Number.isInteger(rawMax) && rawMax >= 0) localMax = rawMax;
    } catch { /* default 5 */ }
    let placementPreference: PeerPlacementPreference = "local";
    try {
      placementPreference = normalizePeerPlacementPreference(
        getSetting(process.cwd(), "coms_peer_placement_preference"),
      );
    } catch { /* default "local" */ }
    const cap = computePeerPoolCapacity({
      localActive: 0,
      localMax,
      remoteMachinesEnabled: enabled,
      machines,
      remoteActiveByAlias: countActivePeersByMachine(),
      placementPreference,
    });
    return {
      local: cap.local,
      remote: cap.remote,
      total: cap.total,
      placementPreference: cap.placementPreference,
    };
  }

  function countActivePeersByMachine(): Map<string, number> {
    const counts = new Map<string, number>();
    if (opts.getActivePeersByMachine) {
      const byMachine = opts.getActivePeersByMachine() ?? {};
      for (const [rawAlias, rawCount] of Object.entries(byMachine)) {
        const alias = rawAlias.trim();
        if (!alias || alias.toLowerCase() === "local") continue;
        if (typeof rawCount === "number" && Number.isFinite(rawCount) && rawCount > 0) {
          counts.set(alias, Math.floor(rawCount));
        }
      }
      return counts;
    }
    if (opts.getPoolCapacity) {
      const cap = opts.getPoolCapacity();
      for (const m of cap?.machines ?? []) {
        const alias = typeof m.alias === "string" ? m.alias.trim() : "";
        if (!alias || alias.toLowerCase() === "local") continue;
        if (typeof m.active === "number" && Number.isFinite(m.active) && m.active > 0) {
          counts.set(alias, Math.floor(m.active));
        }
      }
      return counts;
    }
    const sessions = opts.sessionsHandler?.getSessions({ remoteCaller: false }) ?? [];
    for (const session of sessions) {
      if (
        session.remote === true &&
        session.machine &&
        session.supervised === true &&
        session.subagentChild !== true
      ) {
        counts.set(session.machine, (counts.get(session.machine) ?? 0) + 1);
      }
    }
    return counts;
  }

  /**
   * Authoritative active count for a remote machine combining live remote sessions
   * AND hub pool-capacity active count (supervised peers + reserved spawn slots) without double-counting.
   */
  function countActivePeersOrSlotsForMachine(alias: string): number {
    const sessionCount = countActivePeersByMachine().get(alias) ?? 0;
    const poolMachine = opts.getPoolCapacity?.().machines?.find((m) => m.alias === alias);
    const poolActive = poolMachine?.active ?? 0;
    return Math.max(sessionCount, poolActive);
  }

  function getActiveSupervisedPeerNamesByMachine(alias: string): string[] {
    const names: string[] = [];
    const seen = new Set<string>();
    const sessions = opts.sessionsHandler?.getSessions({ remoteCaller: false }) ?? [];
    for (const session of sessions) {
      if (
        session.remote === true &&
        session.machine === alias &&
        session.supervised === true &&
        session.subagentChild !== true
      ) {
        const name = (session.cname || session.sessionId).trim();
        if (name && !seen.has(name)) {
          seen.add(name);
          names.push(name);
        }
      }
    }
    return names;
  }

  const inFlightImageSyncs = new Map<string, Promise<SyncRemotePodmanImageResult>>();
  const inFlightRexSyncs = new Map<string, { forceRestart: boolean; promise: Promise<SyncRemoteRexResult> }>();
  const rexStatusByAlias = new Map<string, RemoteMachineRexStatus>();

  function buildDerivedRexStatusFromSync(syncRes: SyncRemoteRexResult): RemoteMachineRexStatus {
    const versionMismatch =
      syncRes.ok === true
        ? false
        : syncRes.reason === "local_outdated" ||
          syncRes.reason === "version_still_mismatched" ||
          Boolean(
            syncRes.localVersion &&
              syncRes.remoteVersionAfter &&
              syncRes.localVersion !== syncRes.remoteVersionAfter,
          );
    return {
      ok: syncRes.ok,
      target: syncRes.target,
      localOk: syncRes.reason !== "local_rex_missing",
      remoteOk: syncRes.reason === "remote_rex_unreachable" ? false : true,
      missing:
        syncRes.reason === "local_rex_missing"
          ? "local"
          : syncRes.reason === "remote_rex_unreachable"
            ? "remote"
            : "none",
      localVersion: syncRes.localVersion ? `rex ${syncRes.localVersion}` : null,
      remoteVersion: syncRes.remoteVersionAfter,
      localNormalizedVersion: syncRes.localVersion,
      remoteNormalizedVersion: syncRes.remoteVersionAfter,
      versionMismatch,
      channel: syncRes.channel,
      userAction: syncRes.userAction ?? null,
      apiRev: null,
      error: syncRes.error ?? null,
    };
  }

  async function refreshMachineRexStatusAfterSync(
    machine: RemoteMachineRecord,
    syncRes: SyncRemoteRexResult,
  ): Promise<RemoteMachineRexStatus> {
    // If tests injected syncRexFn without injecting a Rex probe/runner, derive status cleanly without spawning rex.
    if (opts.syncRexFn && !opts.probeRexBothEndsFn && !opts.rexDeps?.runRex) {
      return buildDerivedRexStatusFromSync(syncRes);
    }
    try {
      const bothEnds = await probeRexBothEndsFn(machine);
      // Preserve more specific userAction from syncRes when mismatch persists (e.g. sudo_password_required / active_peers / local_outdated).
      if (!bothEnds.ok && bothEnds.versionMismatch && syncRes.userAction) {
        return { ...bothEnds, userAction: syncRes.userAction };
      }
      return bothEnds;
    } catch (err: unknown) {
      log.warn("remote_machine_rex_status_refresh_failed", {
        alias: machine.alias,
        error: err instanceof Error ? err.message : String(err),
      });
      return buildDerivedRexStatusFromSync(syncRes);
    }
  }

  function listMachines(listOpts: { remoteCaller?: boolean; targetTag?: string | null } = {}): MachineListEntry[] {
    const machines = loadMachines();
    const peerCounts = countActivePeersByMachine();
    const persistedStatuses = readRemoteMachineImageStatuses(opts.imageStatusPath);
    const targetTag =
      listOpts.targetTag !== undefined
        ? listOpts.targetTag
        : machines.length > 0
          ? resolveTargetImageTag()
          : null;
    return machines.map((m) => {
      const cachedRex = !listOpts.remoteCaller ? rexStatusByAlias.get(m.alias) : undefined;
      return {
        ...redactRemoteMachine(m, { remoteCaller: listOpts.remoteCaller }),
        activePeers: peerCounts.get(m.alias) ?? 0,
        ...(cachedRex ? { rexStatus: cachedRex } : {}),
        imageStatus: buildRemoteMachineImageStatusView(m.alias, targetTag, persistedStatuses, {
          remoteCaller: listOpts.remoteCaller,
        }),
      };
    });
  }

  async function runSyncMachineImage(aliasRaw: unknown): Promise<SyncRemotePodmanImageResult> {
    const aliasCheck = validateRemoteMachineAlias(aliasRaw);
    if (!aliasCheck.ok) {
      throw makeRpcError("invalid_request", aliasCheck.error);
    }
    const machines = loadMachines();
    const machine = machines.find((m) => m.alias === aliasCheck.value);
    if (!machine) {
      throw makeRpcError("not_found", `Remote machine "${aliasCheck.value}" not found`);
    }
    if ((machine.backend as unknown) !== "podman") {
      throw makeRpcError(
        "invalid_request",
        formatUnsupportedRemoteBackendError(machine.alias, machine.backend),
      );
    }

    const existing = inFlightImageSyncs.get(machine.alias);
    if (existing) {
      log.debug("remote_machine_image_sync_deduplicated", { alias: machine.alias });
      return await existing;
    }

    const task = (async (): Promise<SyncRemotePodmanImageResult> => {
      const prev = readRemoteMachineImageStatuses(opts.imageStatusPath)[machine.alias];
      const targetTag = resolveTargetImageTag();
      updateRemoteMachineImageStatus(
        machine.alias,
        {
          targetImage: targetTag ?? prev?.targetImage ?? null,
          imagePresent: prev?.imagePresent ?? null,
          ...(prev?.remoteImages ? { remoteImages: prev.remoteImages } : {}),
          syncState: "syncing",
          lastCheckedAt: new Date().toISOString(),
          error: null,
        },
        opts.imageStatusPath,
        log,
      );

      const res = await syncImageFn(machine);
      const nowIso = new Date().toISOString();
      const latestPrev = readRemoteMachineImageStatuses(opts.imageStatusPath)[machine.alias] ?? prev;
      if (res.ok) {
        const nextImages = Array.from(new Set([...(latestPrev?.remoteImages ?? []), res.targetImage]));
        updateRemoteMachineImageStatus(
          machine.alias,
          {
            targetImage: res.targetImage,
            imagePresent: true,
            remoteImages: nextImages,
            syncState: "ready",
            syncMethod: res.method,
            lastCheckedAt: nowIso,
            lastSyncedAt: nowIso,
            error: null,
          },
          opts.imageStatusPath,
          log,
        );
      } else {
        updateRemoteMachineImageStatus(
          machine.alias,
          {
            targetImage: res.targetImage ?? targetTag ?? latestPrev?.targetImage ?? null,
            imagePresent: false,
            ...(latestPrev?.remoteImages ? { remoteImages: latestPrev.remoteImages } : {}),
            syncState: "error",
            syncMethod: res.method ?? null,
            lastCheckedAt: nowIso,
            error: res.error,
          },
          opts.imageStatusPath,
          log,
        );
      }
      return res;
    })();

    inFlightImageSyncs.set(machine.alias, task);
    try {
      return await task;
    } finally {
      if (inFlightImageSyncs.get(machine.alias) === task) {
        inFlightImageSyncs.delete(machine.alias);
      }
    }
  }

  async function checkSourceIp(machine: RemoteMachineRecord, remoteAddress?: string): Promise<boolean> {
    if (machine.verifySourceIp !== true) return true;
    const strippedHost =
      machine.host.startsWith("[") && machine.host.endsWith("]")
        ? machine.host.slice(1, -1)
        : machine.host;
    if (net.isIP(strippedHost) !== 0) {
      return verifyMachineSourceIp(remoteAddress, machine.host);
    }
    const resolved = await lookupIps(strippedHost);
    return verifyMachineSourceIp(remoteAddress, machine.host, resolved);
  }

  async function verifyBearerToken(
    rawToken: string,
    remoteAddress?: string,
  ): Promise<{ ok: true; machine: RemoteMachineRecord } | { ok: false; status: 401 | 403; error: string }> {
    if (typeof rawToken !== "string" || rawToken.length === 0) {
      return { ok: false, status: 401, error: "Invalid or unauthorized bearer token" };
    }
    const machines = loadMachines();
    let matched: RemoteMachineRecord | null = null;
    // Scan every entry without short-circuiting so verification time does not leak position.
    for (const m of machines) {
      if (verifyMachineToken(rawToken, m.tokenHash)) {
        matched = m;
      }
    }
    if (!matched) {
      return { ok: false, status: 401, error: "Invalid or unauthorized bearer token" };
    }
    if (!isEnabledFn()) {
      log.warn("remote_machines_feature_disabled_auth", { kind: "machine_bearer_token", alias: matched.alias });
      return { ok: false, status: 403, error: REMOTE_MACHINES_DISABLED_HINT };
    }
    if (!matched.enabled) {
      log.warn("remote_machine_auth_disabled", { alias: matched.alias });
      return { ok: false, status: 403, error: `Remote machine "${matched.alias}" is disabled` };
    }
    const ipOk = await checkSourceIp(matched, remoteAddress);
    if (!ipOk) {
      log.warn("remote_machine_auth_source_ip_mismatch", {
        alias: matched.alias,
        expectedHost: matched.host,
        remoteAddress: remoteAddress ?? null,
      });
      return {
        ok: false,
        status: 403,
        error: `Source IP mismatch for remote machine "${matched.alias}"`,
      };
    }
    return { ok: true, machine: matched };
  }

  async function verifyMachineEnabledAndIp(
    alias: string,
    remoteAddress?: string,
  ): Promise<{ ok: true; machine: RemoteMachineRecord } | { ok: false; status: 403; error: string }> {
    if (!isEnabledFn()) {
      log.warn("remote_machines_feature_disabled_auth", { kind: "machine_token", alias });
      return { ok: false, status: 403, error: REMOTE_MACHINES_DISABLED_HINT };
    }
    const machines = loadMachines();
    const matched = machines.find((m) => m.alias === alias);
    if (!matched) {
      log.warn("remote_machine_token_unknown_alias", { alias });
      return { ok: false, status: 403, error: `Remote machine "${alias}" is not registered` };
    }
    if (!matched.enabled) {
      log.warn("remote_machine_token_disabled", { alias });
      return { ok: false, status: 403, error: `Remote machine "${alias}" is disabled` };
    }
    const ipOk = await checkSourceIp(matched, remoteAddress);
    if (!ipOk) {
      log.warn("remote_machine_token_source_ip_mismatch", {
        alias,
        expectedHost: matched.host,
        remoteAddress: remoteAddress ?? null,
      });
      return { ok: false, status: 403, error: `Source IP mismatch for remote machine "${alias}"` };
    }
    return { ok: true, machine: matched };
  }

  function assertMachinesEnabled(action: string): void {
    if (!isEnabledFn()) {
      log.warn("machines_rpc_disabled", { action });
      throw makeRpcError("disabled", REMOTE_MACHINES_DISABLED_HINT);
    }
  }

  function enforceDisabledIfNeeded(): { revokedTokens: number; disconnectedPeers: number } {
    if (isEnabledFn()) {
      return { revokedTokens: 0, disconnectedPeers: 0 };
    }
    const revokedTokens = opts.revokeAllRemoteTokens?.() ?? 0;
    const disconnectedPeers = opts.disconnectAllRemotePeers?.(REMOTE_MACHINES_DISABLED_HINT) ?? 0;
    if (revokedTokens > 0 || disconnectedPeers > 0) {
      log.info("remote_machines_disabled_enforced", { revokedTokens, disconnectedPeers });
    }
    return { revokedTokens, disconnectedPeers };
  }

  function assertTrustedCaller(ctx: WsHubRpcContext, action: string): void {
    if (ctx.remoteMachine || ctx.token?.remote === true) {
      log.warn("machines_rpc_forbidden_remote_machine", {
        action,
        machine: ctx.remoteMachine?.alias ?? ctx.token?.machine ?? null,
      });
      throw makeRpcError("forbidden", `Remote machine peers are not authorized to run ${action}`);
    }
    if (ctx.callerRole === "peer") {
      const callerSession = ctx.callerSessionId
        ? opts.sessionsHandler?.getSession(ctx.callerSessionId, { remoteCaller: false })
        : null;
      if (ctx.token || ctx.remoteCaller || callerSession?.supervised === true) {
        log.warn("machines_rpc_forbidden_peer", {
          action,
          callerSessionId: ctx.callerSessionId ?? null,
          hasToken: Boolean(ctx.token),
          remoteCaller: ctx.remoteCaller,
          supervised: callerSession?.supervised === true,
        });
        throw makeRpcError("forbidden", `Only trusted client or local TUI callers may run ${action}`);
      }
      return;
    }
    // callerRole === "client": allowed for loopback or authenticated client-role bearer token
    if (ctx.remoteCaller && ctx.token?.role !== "client") {
      log.warn("machines_rpc_forbidden_client", { action, remoteCaller: ctx.remoteCaller });
      throw makeRpcError("forbidden", `Client caller is not authorized to run ${action}`);
    }
  }

  function assertAuthorizedSettingsMutation(
    ctx: WsHubRpcContext,
    action: string,
    proofToken: unknown,
    authOpts?: { allowPidashBrowser?: boolean; clientBinding?: string },
  ): SettingsMutationProof {
    const allowBrowser = authOpts?.allowPidashBrowser === true;
    const binding =
      allowBrowser && ctx.callerRole === "client"
        ? (authOpts?.clientBinding ?? "")
        : buildSettingsRpcSessionBinding(ctx.callerSessionId ?? "");
    const auth = authorizeWsHubSettingsMutation(ctx, action, proofToken, {
      binding,
      allowedChannels: allowBrowser ? ["interactive_tui", "pidash_browser_ui"] : ["interactive_tui"],
      isCallerSessionRestricted: (sid) => {
        const callerSession = opts.sessionsHandler?.getSession(sid, { remoteCaller: false });
        return (
          callerSession?.supervised === true ||
          callerSession?.subagentChild === true ||
          callerSession?.remote === true
        );
      },
      ...(opts.sessionsHandler
        ? {
            requireRegisteredSession: (sid: string) =>
              Boolean(opts.sessionsHandler?.getSession(sid, { remoteCaller: false })),
          }
        : {}),
      secret: opts.settingsAuthSecret,
      replayScope: "ws-hub-machines",
    });
    if (!auth.ok) {
      throw makeRpcError("forbidden", auth.error);
    }
    return auth.proof;
  }

  return {
    domain: "machines",

    isEnabled: () => isEnabledFn(),

    getMachines(): RemoteMachineRecord[] {
      return loadMachines();
    },

    listMachines,
    getHubToken: () => loadHubTokenFn(),
    ensureHubToken: () => ensureHubTokenFn(),
    resolveHubWsUrl,
    findMatchingMachine,
    verifyStaticHubToken,
    verifyBearerToken,
    verifyMachineEnabledAndIp,

    getStatusSnapshot(ctx: { remoteCaller: boolean; isLoopback?: boolean }): unknown {
      const enabled = isEnabledFn();
      if (!enabled) {
        enforceDisabledIfNeeded();
      }
      const isRemote = ctx.remoteCaller || ctx.isLoopback === false;
      const podmanTargetImage = resolveTargetImageTag();
      const machines = listMachines({ remoteCaller: isRemote, targetTag: podmanTargetImage });
      const wsRes = resolveHubWsUrl();
      const inRex = Boolean(resolveLiveCallerRexBlock());
      return {
        enabled,
        count: machines.length,
        podmanTargetImage,
        machines,
        ...(!isRemote
          ? {
              ...(enabled ? { hubToken: loadHubTokenFn() } : {}),
              hubWsUrl: wsRes.ok ? wsRes.wsUrl : null,
              inRex,
            }
          : {}),
      };
    },

    onHttpRoute(url: URL, req: IncomingMessage, res: ServerResponse, ctx: WsHubHttpContext): boolean | Promise<boolean> {
      if (url.pathname === "/api/machines/sync-image") {
        const method = (req.method || "GET").toUpperCase();
        if (method !== "POST") {
          sendJson(res, 405, { error: "Method not allowed" });
          return true;
        }
        const origin = req.headers.origin;
        if (origin && !isAllowedDaemonOrigin(origin, req.headers.host, opts.getHubBind?.() ?? "127.0.0.1")) {
          log.warn("machines_sync_image_rejected_origin", { origin, host: req.headers.host });
          sendJson(res, 403, { error: "Forbidden Origin header" });
          return true;
        }
        const isAllowedCaller = ctx.token
          ? ctx.token.role === "client" && ctx.token.remote !== true
          : ctx.isLoopback === true;
        if (!isAllowedCaller) {
          log.warn("machines_sync_image_rejected_caller", {
            role: ctx.token?.role ?? null,
            remote: ctx.token?.remote ?? null,
            isLoopback: ctx.isLoopback,
          });
          sendJson(res, 403, { error: "Image sync requires a loopback request or client-role bearer token" });
          return true;
        }
        if (!isEnabledFn()) {
          sendJson(res, 403, { error: REMOTE_MACHINES_DISABLED_HINT, code: "disabled" });
          return true;
        }
        const contentType = String(req.headers["content-type"] ?? "").trim().toLowerCase();
        if (!/^application\/json(?:\s*;|$)/.test(contentType)) {
          sendJson(res, 415, { error: "Content-Type must be application/json" });
          return true;
        }
        return (async () => {
          const bodyRes = await readJsonBody(req);
          if (!bodyRes.ok) {
            sendJson(res, bodyRes.status, { error: bodyRes.error });
            return true;
          }
          try {
            const result = await runSyncMachineImage(bodyRes.data.alias);
            sendJson(res, result.ok ? 200 : 502, result);
          } catch (err: any) {
            const code = typeof err?.code === "string" ? err.code : "sync_failed";
            const status = code === "invalid_request" ? 400 : code === "not_found" ? 404 : 500;
            sendJson(res, status, { ok: false, error: err instanceof Error ? err.message : String(err), code });
          }
          return true;
        })();
      }

      if (url.pathname !== "/api/machines") return false;
      const method = (req.method || "GET").toUpperCase();
      if (method !== "GET") {
        sendJson(res, 405, { error: "Method not allowed" });
        return true;
      }
      const enabled = isEnabledFn();
      if (!enabled) {
        enforceDisabledIfNeeded();
      }
      const isRemote = ctx.remoteCaller || ctx.isLoopback === false;
      const wsRes = resolveHubWsUrl();
      const inRex = Boolean(resolveLiveCallerRexBlock());
      const podmanTargetImage = resolveTargetImageTag();
      const poolCapacity = buildPoolCapacityPayload(enabled);
      sendJson(res, 200, {
        enabled,
        rexImportSupported: true,
        podmanTargetImage,
        machines: listMachines({ remoteCaller: isRemote, targetTag: podmanTargetImage }),
        ...poolCapacity,
        ...(!isRemote
          ? {
              ...(enabled ? { hubToken: loadHubTokenFn() } : {}),
              hubWsUrl: wsRes.ok ? wsRes.wsUrl : null,
              inRex,
            }
          : {}),
      });
      return true;
    },

    async onRpc(ctx: WsHubRpcContext, req: WsHubRpcRequestMessage): Promise<unknown> {
      const p = req.params ?? {};

      switch (req.method) {
        case "list":
        case "machines.list": {
          const enabled = isEnabledFn();
          if (!enabled) {
            enforceDisabledIfNeeded();
          }
          const isRemote = ctx.remoteCaller || ctx.isLoopback === false;
          const wsRes = resolveHubWsUrl();
          const inRex = Boolean(resolveLiveCallerRexBlock({ callerSessionId: ctx.callerSessionId }));
          const podmanTargetImage = resolveTargetImageTag();
          const poolCapacity = buildPoolCapacityPayload(enabled);
          return {
            enabled,
            rexImportSupported: true,
            podmanTargetImage,
            machines: listMachines({ remoteCaller: isRemote, targetTag: podmanTargetImage }),
            ...poolCapacity,
            ...(!isRemote
              ? {
                  ...(enabled ? { hubToken: loadHubTokenFn() } : {}),
                  hubWsUrl: wsRes.ok ? wsRes.wsUrl : null,
                  inRex,
                }
              : {}),
          };
        }

        case "enforce_disabled":
        case "machines.enforce_disabled": {
          assertTrustedCaller(ctx, "machines.enforce_disabled");
          const counts = enforceDisabledIfNeeded();
          return {
            ok: true,
            enabled: isEnabledFn(),
            ...counts,
          };
        }

        case "probe":
        case "machines.probe": {
          assertMachinesEnabled("machines.probe");
          assertTrustedCaller(ctx, "machines.probe");
          const aliasCheck = validateRemoteMachineAlias(p.alias);
          if (!aliasCheck.ok) {
            throw makeRpcError("invalid_request", aliasCheck.error);
          }
          const machines = loadMachines();
          const machine = machines.find((m) => m.alias === aliasCheck.value);
          if (!machine) {
            throw makeRpcError("not_found", `Remote machine "${aliasCheck.value}" not found`);
          }
          if ((machine.backend as unknown) !== "podman") {
            throw makeRpcError(
              "invalid_request",
              formatUnsupportedRemoteBackendError(machine.alias, machine.backend),
            );
          }
          const bind = opts.getHubBind?.() ?? "127.0.0.1";
          const port = opts.getHubPort?.() ?? 19192;
          const probeTarget = resolveHubProbeUrlForRemote({ bind, port });
          const hubProbeUrl = probeTarget.ok ? probeTarget.probeUrl : `http://${bind}:${port}/api/health`;
          const probeStartedAt = new Date().toISOString();
          const probeRes = await probeFn(machine, hubProbeUrl);
          if (probeRes.rexStatus) {
            rexStatusByAlias.set(machine.alias, probeRes.rexStatus);
          }
          const probedHostId = probeRes.rexStatus?.hostId ?? null;
          if (pendingRexPreviousAliasByAlias.has(machine.alias)) {
            await reconcileRexHostUpdateBestEffort({
              previousAlias: machine.alias,
              nextAlias: machine.alias,
              hostId: probedHostId,
            });
          } else {
            await syncRexHostBestEffort(machine, { hostId: probedHostId });
          }
          {
            const prev = readRemoteMachineImageStatuses(opts.imageStatusPath)[machine.alias];
            const resolvedTarget = probeRes.targetImage ?? resolveTargetImageTag() ?? prev?.targetImage ?? null;
            const supersededBySync =
              inFlightImageSyncs.has(machine.alias) ||
              prev?.syncState === "syncing" ||
              Boolean(
                prev?.lastSyncedAt &&
                  prev.lastSyncedAt >= probeStartedAt &&
                  (!resolvedTarget || prev.targetImage === resolvedTarget),
              );
            if (supersededBySync) {
              log.debug("remote_machine_probe_stale_status_skipped", {
                alias: machine.alias,
                probeStartedAt,
                lastSyncedAt: prev?.lastSyncedAt ?? null,
                prevSyncState: prev?.syncState ?? null,
              });
            } else {
              const inferredImagePresent =
                probeRes.imagePresent !== undefined
                  ? probeRes.imagePresent
                  : probeRes.rexOk && Boolean(probeRes.versions.podman)
                    ? probeRes.backendOk
                    : null;
              updateRemoteMachineImageStatus(
                machine.alias,
                {
                  targetImage: resolvedTarget,
                  imagePresent: inferredImagePresent,
                  remoteImages: probeRes.remoteImages ?? prev?.remoteImages ?? [],
                  syncState:
                    inferredImagePresent === true
                      ? "ready"
                      : probeRes.rexOk && Boolean(probeRes.versions.podman)
                        ? "missing"
                        : "error",
                  syncMethod: prev?.syncMethod ?? null,
                  lastCheckedAt: new Date().toISOString(),
                  lastSyncedAt: prev?.lastSyncedAt ?? null,
                  error: probeRes.ok ? null : (probeRes.errors[0] ?? null),
                },
                opts.imageStatusPath,
                log,
              );
            }
          }
          return probeRes;
        }

        case "sync_image":
        case "machines.sync_image": {
          assertMachinesEnabled("machines.sync_image");
          assertTrustedCaller(ctx, "machines.sync_image");
          return await runSyncMachineImage(p.alias);
        }

        case "sync_rex":
        case "machines.sync_rex": {
          assertMachinesEnabled("machines.sync_rex");
          assertTrustedCaller(ctx, "machines.sync_rex");
          const aliasCheck = validateRemoteMachineAlias(p.alias);
          if (!aliasCheck.ok) {
            throw makeRpcError("invalid_request", aliasCheck.error);
          }
          if (p.forceRestart !== undefined && typeof p.forceRestart !== "boolean") {
            throw makeRpcError("invalid_request", "forceRestart must be a boolean");
          }
          const machine = loadMachines().find((m) => m.alias === aliasCheck.value);
          if (!machine) {
            throw makeRpcError("not_found", `Remote machine "${aliasCheck.value}" not found`);
          }
          const forceRestart = p.forceRestart === true;
          const activePeerNames = getActiveSupervisedPeerNamesByMachine(machine.alias);

          let existing = inFlightRexSyncs.get(machine.alias);
          let syncRes: SyncRemoteRexResult | null = null;
          if (existing) {
            if (!forceRestart || existing.forceRestart) {
              log.debug("remote_machine_rex_sync_deduplicated", {
                alias: machine.alias,
                forceRestart,
                existingForceRestart: existing.forceRestart,
              });
              syncRes = await existing.promise;
            } else {
              // Wait for the in-flight non-forced sync to finish; if it did not complete, run a fresh forced sync.
              log.debug("remote_machine_rex_sync_waiting_for_non_forced", { alias: machine.alias });
              const priorRes = await existing.promise.catch(() => null);
              if (priorRes?.ok) {
                syncRes = priorRes;
              }
            }
          }

          if (!syncRes) {
            const refreshedActivePeers = getActiveSupervisedPeerNamesByMachine(machine.alias);
            const promise = syncRexFn(machine, {
              forceRestart,
              activePeerNames: refreshedActivePeers.length > 0 ? refreshedActivePeers : activePeerNames,
            });
            const entry = { forceRestart, promise };
            inFlightRexSyncs.set(machine.alias, entry);
            try {
              syncRes = await promise;
            } finally {
              if (inFlightRexSyncs.get(machine.alias) === entry) {
                inFlightRexSyncs.delete(machine.alias);
              }
            }
          }

          const refreshedRexStatus = await refreshMachineRexStatusAfterSync(machine, syncRes);
          rexStatusByAlias.set(machine.alias, refreshedRexStatus);
          const resultWithStatus: SyncRemoteRexResult = {
            ...syncRes,
            rexStatus: refreshedRexStatus,
          };

          ctx.broadcastEvent({
            domain: "machines",
            event: WS_HUB_MACHINES_REX_STATUS_UPDATED_EVENT,
            payload: {
              alias: machine.alias,
              rexStatus: refreshedRexStatus,
              syncResult: resultWithStatus,
            },
            filterForClient: (meta) => (meta.remoteCaller || meta.isLoopback === false ? "drop" : "full"),
          });

          log.info("remote_machine_rex_sync_rpc_done", {
            alias: machine.alias,
            status: syncRes.status,
            reason: syncRes.reason,
            restarted: syncRes.restarted,
            forceRestart,
            activePeerCount: activePeerNames.length,
          });
          return resultWithStatus;
        }

        case "rex_status":
        case "machines.rex_status": {
          assertTrustedCaller(ctx, "machines.rex_status");
          const local = await probeLocalRex(rexDeps);
          if (typeof p.alias === "string" && p.alias.trim()) {
            const aliasCheck = validateRemoteMachineAlias(p.alias);
            if (!aliasCheck.ok) {
              throw makeRpcError("invalid_request", aliasCheck.error);
            }
            const machine = loadMachines().find((m) => m.alias === aliasCheck.value);
            if (!machine) {
              throw makeRpcError("not_found", `Remote machine "${aliasCheck.value}" not found`);
            }
            const bothEnds = await probeRexBothEndsFn(machine);
            rexStatusByAlias.set(machine.alias, bothEnds);
            return { ok: bothEnds.ok, local, machine: bothEnds };
          }
          return { ok: local.ok, local };
        }

        case "peer_logs":
        case "machines.peer_logs": {
          assertMachinesEnabled("machines.peer_logs");
          assertTrustedCaller(ctx, "machines.peer_logs");
          const aliasCheck = validateRemoteMachineAlias(p.alias);
          if (!aliasCheck.ok) {
            throw makeRpcError("invalid_request", aliasCheck.error);
          }
          const blockId = typeof p.blockId === "string" ? p.blockId.trim() : "";
          if (!blockId) {
            throw makeRpcError("invalid_request", "blockId is required");
          }
          const machine = loadMachines().find((m) => m.alias === aliasCheck.value);
          if (!machine) {
            throw makeRpcError("not_found", `Remote machine "${aliasCheck.value}" not found`);
          }
          const tailLines =
            typeof p.tailLines === "number" && Number.isInteger(p.tailLines) && p.tailLines > 0
              ? Math.min(p.tailLines, 5000)
              : undefined;
          const [capture, proc] = await Promise.all([
            rexCaptureBlock(machine, blockId, { tailLines }, rexDeps),
            rexBlockProcessStatus(machine, blockId, rexDeps),
          ]);
          return { ok: capture.ok && proc.ok, alias: machine.alias, blockId, capture, process: proc };
        }

        case "attach":
        case "machines.attach": {
          assertMachinesEnabled("machines.attach");
          assertTrustedCaller(ctx, "machines.attach");
          const aliasCheck = validateRemoteMachineAlias(p.alias);
          if (!aliasCheck.ok) {
            throw makeRpcError("invalid_request", aliasCheck.error);
          }
          const machine = loadMachines().find((m) => m.alias === aliasCheck.value);
          if (!machine) {
            throw makeRpcError("not_found", `Remote machine "${aliasCheck.value}" not found`);
          }
          if ((machine.backend as unknown) !== "podman") {
            throw makeRpcError(
              "invalid_request",
              formatUnsupportedRemoteBackendError(machine.alias, machine.backend),
            );
          }
          const isRemote = ctx.remoteCaller || ctx.isLoopback === false;
          const liveRexBlock = isRemote
            ? null
            : resolveLiveCallerRexBlock({
                explicitBlock: "rexBlock" in p ? p.rexBlock : undefined,
                callerSessionId: ctx.callerSessionId,
              });
          const plan = buildRexAttachPlan(machine, {
            containerName: typeof p.containerName === "string" ? p.containerName : undefined,
            preferMode: p.preferMode === "window" ? "window" : "split",
            rexBlock: liveRexBlock,
            remoteCaller: isRemote,
            env: rexDeps.env,
          });
          if (p.execute === true) {
            if (isRemote) {
              throw makeRpcError("forbidden", "Executing local Rex attach is only allowed for loopback callers");
            }
            const execRes = await executeRexAttach(plan, rexDeps);
            return { ok: execRes.ok, plan, ...(execRes.ok ? {} : { error: execRes.error }) };
          }
          return { ok: true, plan };
        }

        case "discover_rex":
        case "machines.discover_rex": {
          assertTrustedCaller(ctx, "machines.discover_rex");
          const disc = await discoverRexHostsBestEffort();
          if (!disc.ok) {
            return {
              ok: false,
              hosts: [],
              importableCount: 0,
              usedFallback: false,
              error: disc.error,
              ...(disc.isolated ? { isolated: true } : {}),
            };
          }
          const annotated = annotateDiscoveredRexHosts(disc.hosts, loadMachines());
          return {
            ok: true,
            hosts: annotated,
            importableCount: annotated.filter((h) => h.importable).length,
            usedFallback: disc.usedFallback,
          };
        }

        case "import_rex":
        case "machines.import_rex": {
          assertMachinesEnabled("machines.import_rex");
          const authProof = assertAuthorizedSettingsMutation(ctx, "machines.import_rex", p._settingsAuth, {
            allowPidashBrowser: true,
            clientBinding: buildSettingsRpcTargetBinding("machines", "global", "import_rex"),
          });
          let aliasFilter: Set<string> | null = null;
          if (p.aliases !== undefined) {
            if (!Array.isArray(p.aliases) || p.aliases.some((a) => typeof a !== "string" || !a.trim())) {
              throw makeRpcError("invalid_request", "aliases must be an array of non-empty strings");
            }
            aliasFilter = new Set(p.aliases.map((a) => (a as string).trim().toLowerCase()));
          }
          const maxPeersOpts = normalizeRexImportMaxPeersOptions({
            maxPeers: p.maxPeers,
            maxPeersByAlias: p.maxPeersByAlias,
          });
          if (!maxPeersOpts.ok) {
            throw makeRpcError("invalid_request", maxPeersOpts.error);
          }
          const isAutoImport = p.auto === true;
          const isRemote = ctx.remoteCaller || ctx.isLoopback === false;
          const disc = await discoverRexHostsBestEffort();
          if (!disc.ok) {
            return {
              ok: false,
              imported: [],
              skipped: [],
              machines: listMachines({ remoteCaller: isRemote }),
              poolCapacity: buildPoolCapacityPayload(isEnabledFn()),
              error: disc.error,
              ...(disc.isolated ? { isolated: true } : {}),
            };
          }
          const current = loadMachines();
          const dismissed = readDismissedRexHosts(opts.rexDismissedPath);
          const annotated = annotateDiscoveredRexHosts(disc.hosts, current);
          const newlyAdded: RemoteMachineRecord[] = [];
          const importedCandidatesForClear: Array<{
            id?: string | null;
            hostId?: string | null;
            label?: string | null;
            alias?: string | null;
            host?: string | null;
            port?: number | null;
          }> = [];
          const skipped: Array<{
            label: string;
            alias: string;
            matchedAlias: string | null;
            reason: string;
          }> = [];
          const nowIso = new Date().toISOString();

          for (let i = 0; i < annotated.length; i++) {
            const entry = annotated[i]!;
            const rawHost = disc.hosts[i]!;
            if (
              aliasFilter &&
              !aliasFilter.has(entry.label.toLowerCase()) &&
              !aliasFilter.has(entry.alias.toLowerCase())
            ) {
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
              isAutoImport &&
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
              skipped.push({
                label: entry.label,
                alias: entry.alias,
                matchedAlias: null,
                reason: "dismissed",
              });
              continue;
            }
            // Also dedup against entries already queued within this same import batch.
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
              ...(!isAutoImport && resolvedMaxPeers.explicit ? { maxPeersConfirmed: true } : {}),
            });
            if (!normalized.ok) {
              skipped.push({
                label: entry.label,
                alias: entry.alias,
                matchedAlias: null,
                reason: normalized.error,
              });
              continue;
            }
            newlyAdded.push(normalized.value);
            importedCandidatesForClear.push({
              id: entry.id,
              hostId: entry.hostId,
              label: entry.label,
              alias: entry.alias,
              host: entry.host,
              port: entry.port,
            });
          }

          if (newlyAdded.length > 0) {
            const saved = saveMachines([...current, ...newlyAdded], authProof);
            if (!saved.ok) {
              throw makeRpcError("persist_failed", saved.error);
            }
            for (const added of newlyAdded) {
              clearPendingRexPreviousAliasMatching(added.alias);
            }
            if (!isAutoImport) {
              clearDismissedRexHosts(importedCandidatesForClear, opts.rexDismissedPath, log);
            }
            const poolCapacity = buildPoolCapacityPayload(isEnabledFn());
            ctx.broadcastEvent({
              domain: "machines",
              event: WS_HUB_MACHINES_CHANGED_EVENT,
              payload: {
                action: "import_rex",
                importedAliases: newlyAdded.map((m) => m.alias),
                count: newlyAdded.length,
                poolCapacity,
              },
              filterForClient: (meta) => (meta.remoteCaller || meta.isLoopback === false ? "drop" : "full"),
            });
            log.info("remote_machines_imported_from_rex", {
              importedCount: newlyAdded.length,
              skippedCount: skipped.length,
              aliases: newlyAdded.map((m) => m.alias),
            });
          }

          const poolCapacity = buildPoolCapacityPayload(isEnabledFn());
          return {
            ok: true,
            imported: newlyAdded.map((m) => redactRemoteMachine(m, { remoteCaller: isRemote })),
            skipped,
            machines: listMachines({ remoteCaller: isRemote }),
            poolCapacity,
          };
        }

        case "add":
        case "machines.add": {
          assertMachinesEnabled("machines.add");
          const rawAliasForAddBinding = typeof p.alias === "string" ? p.alias.trim().toLowerCase() : "";
          const authProof = assertAuthorizedSettingsMutation(ctx, "machines.add", p._settingsAuth, {
            allowPidashBrowser: true,
            clientBinding: rawAliasForAddBinding
              ? buildSettingsRpcTargetBinding("machines", "global", rawAliasForAddBinding)
              : "",
          });
          const { plaintextToken, tokenHash } = mintRemoteMachineToken();
          const normalized = normalizeRemoteMachineEntry({
            alias: p.alias,
            host: p.host,
            port: p.port ?? DEFAULT_SSH_PORT,
            user: p.user,
            ...(p.identityFile !== undefined ? { identityFile: p.identityFile } : {}),
            backend: p.backend,
            maxPeers: p.maxPeers ?? DEFAULT_REMOTE_MAX_PEERS,
            enabled: p.enabled ?? true,
            tokenHash,
            ...(p.verifySourceIp !== undefined ? { verifySourceIp: p.verifySourceIp } : {}),
            createdAt: new Date().toISOString(),
          });
          if (!normalized.ok) {
            throw makeRpcError("invalid_request", normalized.error);
          }
          // Duplicate-on-add guard: run Rex discovery BEFORE reading current machines to avoid read-await-write races,
          // and fail closed if Rex host discovery fails (except intentional null/isolated test bypass).
          const rexDiscovery = await discoverRexHostsForAddGuard();
          if (rexDiscovery !== null) {
            const isStatelessUnsupported =
              !rexDiscovery.ok &&
              /\bnot_supported\b|without a state directory/i.test(`${rexDiscovery.stderr} ${rexDiscovery.error}`);
            if (!rexDiscovery.ok && !rexDiscovery.isolated && !isStatelessUnsupported) {
              log.warn("remote_machine_add_blocked_rex_discovery_failed", {
                requestedAlias: normalized.value.alias,
                error: rexDiscovery.error,
              });
              throw makeRpcError(
                "rex_unavailable",
                `Cannot verify whether "${normalized.value.alias}" already exists in Rex because Rex host discovery failed: ${rexDiscovery.error}. Ensure local rex server is reachable and retry.`,
              );
            }
            if (rexDiscovery.ok && rexDiscovery.hosts.length > 0) {
              const rexMatch = findMatchingRexRemoteHost(normalized.value, rexDiscovery.hosts);
              if (rexMatch) {
                const rexHost = rexMatch.host;
                const rexEndpoint = `${rexHost.user}@${rexHost.host}:${rexHost.port}`;
                const matchDesc =
                  rexMatch.matchedBy === "label"
                    ? `label "${rexHost.label}"`
                    : `endpoint "${rexEndpoint}"`;
                log.warn("remote_machine_add_blocked_existing_rex_host", {
                  requestedAlias: normalized.value.alias,
                  rexLabel: rexHost.label,
                  rexEndpoint,
                  matchedBy: rexMatch.matchedBy,
                });
                throw makeRpcError(
                  "conflict",
                  `Remote machine already exists in Rex (${matchDesc} — Rex host "${rexHost.label}" at ${rexEndpoint}). Use or enable the existing imported Rex machine in Remote Machines (/coms-machines or PiDash Machines) instead of adding a duplicate.`,
                );
              }
            }
          }
          const current = loadMachines();
          if (current.some((m) => m.alias === normalized.value.alias)) {
            throw makeRpcError("conflict", `Remote machine "${normalized.value.alias}" already exists`);
          }
          const saved = saveMachines([...current, normalized.value], authProof);
          if (!saved.ok) {
            throw makeRpcError("persist_failed", saved.error);
          }
          clearPendingRexPreviousAliasMatching(normalized.value.alias);
          await syncRexHostBestEffort(normalized.value);
          const isRemote = ctx.remoteCaller || ctx.isLoopback === false;
          const hubToken = ensureHubTokenFn();
          const provisioning = await provisionMachineWithHubConfig(normalized.value, plaintextToken);
          const poolCapacity = buildPoolCapacityPayload(isEnabledFn());
          ctx.broadcastEvent({
            domain: "machines",
            event: WS_HUB_MACHINES_CHANGED_EVENT,
            payload: {
              action: "add",
              alias: normalized.value.alias,
              machine: redactRemoteMachine(normalized.value, { remoteCaller: false }),
              poolCapacity,
            },
            filterForClient: (meta) => (meta.remoteCaller || meta.isLoopback === false ? "drop" : "full"),
          });
          log.info("remote_machine_added", {
            alias: normalized.value.alias,
            host: normalized.value.host,
            backend: normalized.value.backend,
            maxPeers: normalized.value.maxPeers,
            provisioned: provisioning.ok,
          });
          return {
            ok: true,
            machine: redactRemoteMachine(normalized.value, { remoteCaller: isRemote }),
            ...(!isRemote ? { plaintextToken, hubToken } : {}),
            provisioning,
            poolCapacity,
          };
        }

        case "update":
        case "machines.update": {
          assertMachinesEnabled("machines.update");
          const rawAliasForBinding = typeof p.alias === "string" ? p.alias.trim() : "";
          const authProof = assertAuthorizedSettingsMutation(ctx, "machines.update", p._settingsAuth, {
            allowPidashBrowser: true,
            clientBinding: rawAliasForBinding
              ? buildSettingsRpcTargetBinding("machines", "global", rawAliasForBinding)
              : "",
          });
          const aliasCheck = validateRemoteMachineAlias(p.alias);
          if (!aliasCheck.ok) {
            throw makeRpcError("invalid_request", aliasCheck.error);
          }
          const current = loadMachines();
          const idx = current.findIndex((m) => m.alias === aliasCheck.value);
          if (idx === -1) {
            throw makeRpcError("not_found", `Remote machine "${aliasCheck.value}" not found`);
          }
          const existing = current[idx]!;
          const normalized = normalizeRemoteMachineEntry({
            alias: p.nextAlias !== undefined ? p.nextAlias : existing.alias,
            host: p.host !== undefined ? p.host : existing.host,
            port: p.port !== undefined ? p.port : existing.port,
            user: p.user !== undefined ? p.user : existing.user,
            identityFile: p.identityFile !== undefined ? p.identityFile : existing.identityFile,
            backend: p.backend !== undefined ? p.backend : existing.backend,
            maxPeers: p.maxPeers !== undefined ? p.maxPeers : existing.maxPeers,
            enabled: p.enabled !== undefined ? p.enabled : existing.enabled,
            tokenHash: existing.tokenHash,
            verifySourceIp: p.verifySourceIp !== undefined ? p.verifySourceIp : existing.verifySourceIp,
            createdAt: existing.createdAt,
            ...(existing.rexId ? { rexId: existing.rexId } : {}),
            ...(existing.rexHostId ? { rexHostId: existing.rexHostId } : {}),
            ...(existing.rexLabel ? { rexLabel: existing.rexLabel } : {}),
            ...(existing.rexImported ? { rexImported: true } : {}),
            ...((p.maxPeers !== undefined && existing.rexImported) || existing.maxPeersConfirmed
              ? { maxPeersConfirmed: true }
              : {}),
          });
          if (!normalized.ok) {
            throw makeRpcError("invalid_request", normalized.error);
          }
          const renamed = normalized.value.alias !== existing.alias;
          const connectionChanged =
            normalized.value.host !== existing.host ||
            normalized.value.port !== existing.port ||
            normalized.value.user !== existing.user ||
            (normalized.value.identityFile ?? "") !== (existing.identityFile ?? "");

          if (renamed && current.some((m, i) => i !== idx && m.alias === normalized.value.alias)) {
            throw makeRpcError("conflict", `Remote machine "${normalized.value.alias}" already exists`);
          }
          if (renamed || connectionChanged) {
            const activeCount = countActivePeersOrSlotsForMachine(existing.alias);
            if (activeCount > 0) {
              const reason = renamed
                ? `rename remote machine "${existing.alias}" to "${normalized.value.alias}"`
                : `change connection details for remote machine "${existing.alias}"`;
              throw makeRpcError(
                "conflict",
                `Cannot ${reason} while ${activeCount} active peer(s) or reserved spawn slot(s) are using it. Stop active peers on "${existing.alias}" first.`,
              );
            }
          }
          const next = [...current];
          next[idx] = normalized.value;
          const saved = saveMachines(next, authProof);
          if (!saved.ok) {
            throw makeRpcError("persist_failed", saved.error);
          }
          if (renamed || connectionChanged || pendingRexPreviousAliasByAlias.has(existing.alias)) {
            await reconcileRexHostUpdateBestEffort({
              previousAlias: existing.alias,
              nextAlias: normalized.value.alias,
            });
          }

          if (connectionChanged) {
            rexStatusByAlias.delete(existing.alias);
            if (renamed) rexStatusByAlias.delete(normalized.value.alias);
          } else if (renamed) {
            const prevRex = rexStatusByAlias.get(existing.alias);
            rexStatusByAlias.delete(existing.alias);
            if (prevRex) rexStatusByAlias.set(normalized.value.alias, prevRex);
          }

          const disabledNow = existing.enabled && !normalized.value.enabled;
          const sourcePolicyTightened =
            (normalized.value.verifySourceIp === true && existing.verifySourceIp !== true) ||
            normalized.value.host !== existing.host;
          const shouldDisconnect = disabledNow || sourcePolicyTightened;
          const disconnectReason = disabledNow
            ? "Remote machine disabled"
            : "Remote machine source-IP policy updated";
          const revokedTokens = shouldDisconnect
            ? (opts.revokeTokensByMachine?.(existing.alias) ?? 0)
            : 0;
          const disconnectedPeers = shouldDisconnect
            ? (opts.disconnectPeersByMachine?.(existing.alias, disconnectReason) ?? 0)
            : 0;

          const poolCapacity = buildPoolCapacityPayload(isEnabledFn());
          ctx.broadcastEvent({
            domain: "machines",
            event: WS_HUB_MACHINES_CHANGED_EVENT,
            payload: {
              action: "update",
              alias: existing.alias,
              nextAlias: normalized.value.alias,
              machine: redactRemoteMachine(normalized.value, { remoteCaller: false }),
              poolCapacity,
            },
            filterForClient: (meta) => (meta.remoteCaller || meta.isLoopback === false ? "drop" : "full"),
          });

          let sync:
            | { attempted: false; ok: true }
            | { attempted: true; ok: true; remoteSettingsPath: string; hubWsUrl: string }
            | { attempted: true; ok: false; error: string } = { attempted: false, ok: true };
          if (connectionChanged) {
            const hubToken = ensureHubTokenFn();
            const syncTimeoutMs =
              typeof opts.updateSyncTimeoutMs === "number" && opts.updateSyncTimeoutMs > 0
                ? opts.updateSyncTimeoutMs
                : 18_000;
            let syncTimer: ReturnType<typeof setTimeout> | null = null;
            const provisioning = await Promise.race([
              provisionMachineWithHubConfig(normalized.value, hubToken).catch(
                (err: unknown): ProvisionRemoteHubConfigResult => ({
                  ok: false,
                  error: err instanceof Error ? err.message : String(err),
                }),
              ),
              new Promise<ProvisionRemoteHubConfigResult>((resolve) => {
                syncTimer = setTimeout(() => {
                  resolve({
                    ok: false,
                    error: `Remote Rex config re-sync timed out after ${Math.round(syncTimeoutMs / 1000) || 1}s (changes were saved; run Sync to retry).`,
                  });
                }, syncTimeoutMs);
                if (typeof syncTimer.unref === "function") syncTimer.unref();
              }),
            ]).finally(() => {
              if (syncTimer) clearTimeout(syncTimer);
            });
            sync = provisioning.ok
              ? {
                  attempted: true,
                  ok: true,
                  remoteSettingsPath: provisioning.remoteSettingsPath,
                  hubWsUrl: provisioning.hubWsUrl,
                }
              : {
                  attempted: true,
                  ok: false,
                  error: provisioning.error,
                };
          }

          const isRemote = ctx.remoteCaller || ctx.isLoopback === false;
          log.info("remote_machine_updated", {
            alias: existing.alias,
            nextAlias: normalized.value.alias,
            host: normalized.value.host,
            port: normalized.value.port,
            user: normalized.value.user,
            maxPeers: normalized.value.maxPeers,
            enabled: normalized.value.enabled,
            connectionChanged,
            syncAttempted: sync.attempted,
            syncOk: sync.ok,
            revokedTokens,
            disconnectedPeers,
          });
          return {
            ok: true,
            alias: existing.alias,
            machine: redactRemoteMachine(normalized.value, { remoteCaller: isRemote }),
            poolCapacity,
            revokedTokens,
            disconnectedPeers,
            sync,
          };
        }

        case "sync":
        case "machines.sync": {
          assertMachinesEnabled("machines.sync");
          const authProof = assertAuthorizedSettingsMutation(ctx, "machines.sync", p._settingsAuth);
          const aliasCheck = validateRemoteMachineAlias(p.alias);
          if (!aliasCheck.ok) {
            throw makeRpcError("invalid_request", aliasCheck.error);
          }
          const current = loadMachines();
          const idx = current.findIndex((m) => m.alias === aliasCheck.value);
          if (idx === -1) {
            throw makeRpcError("not_found", `Remote machine "${aliasCheck.value}" not found`);
          }
          const machine = current[idx]!;
          const { plaintextToken, tokenHash } = mintRemoteMachineToken();
          const updated: RemoteMachineRecord = {
            ...machine,
            tokenHash,
          };
          const provisioning = await provisionMachineWithHubConfig(updated, plaintextToken);
          if (!provisioning.ok) {
            return { ok: false, alias: machine.alias, error: provisioning.error };
          }
          const latest = loadMachines();
          const latestIdx = latest.findIndex((m) => m.alias === aliasCheck.value);
          if (latestIdx === -1) {
            throw makeRpcError("not_found", `Remote machine "${aliasCheck.value}" not found`);
          }
          const next = [...latest];
          next[latestIdx] = { ...latest[latestIdx]!, tokenHash };
          const saved = saveMachines(next, authProof);
          if (!saved.ok) {
            throw makeRpcError("persist_failed", saved.error);
          }
          if (pendingRexPreviousAliasByAlias.has(next[latestIdx]!.alias)) {
            await reconcileRexHostUpdateBestEffort({
              previousAlias: next[latestIdx]!.alias,
              nextAlias: next[latestIdx]!.alias,
            });
          } else {
            await syncRexHostBestEffort(next[latestIdx]!);
          }
          return {
            ok: true,
            alias: machine.alias,
            remoteSettingsPath: provisioning.remoteSettingsPath,
            hubWsUrl: provisioning.hubWsUrl,
          };
        }

        case "remove":
        case "machines.remove": {
          assertMachinesEnabled("machines.remove");
          const authProof = assertAuthorizedSettingsMutation(ctx, "machines.remove", p._settingsAuth);
          const aliasCheck = validateRemoteMachineAlias(p.alias);
          if (!aliasCheck.ok) {
            throw makeRpcError("invalid_request", aliasCheck.error);
          }
          const current = loadMachines();
          const targetMachine = current.find((m) => m.alias === aliasCheck.value);
          const next = current.filter((m) => m.alias !== aliasCheck.value);
          if (next.length === current.length) {
            throw makeRpcError("not_found", `Remote machine "${aliasCheck.value}" not found`);
          }
          const saved = saveMachines(next, authProof);
          if (!saved.ok) {
            throw makeRpcError("persist_failed", saved.error);
          }
          await rexHostRegistryQueue;
          const retainedPrevAlias = pendingRexPreviousAliasByAlias.get(aliasCheck.value) ?? null;
          pendingRexPreviousAliasByAlias.delete(aliasCheck.value);
          clearPendingRexPreviousAliasMatching(aliasCheck.value);
          if (targetMachine?.rexImported === true) {
            recordDismissedRexHost(targetMachine, opts.rexDismissedPath, log);
            log.debug("remote_machine_rex_host_remove_skipped_imported", { alias: aliasCheck.value });
          } else {
            await removeRexHostBestEffort(aliasCheck.value);
            if (
              retainedPrevAlias &&
              retainedPrevAlias.trim().toLowerCase() !== aliasCheck.value.trim().toLowerCase() &&
              !next.some((m) => m.alias.trim().toLowerCase() === retainedPrevAlias.trim().toLowerCase())
            ) {
              await removeRexHostBestEffort(retainedPrevAlias);
            }
          }
          rexStatusByAlias.delete(aliasCheck.value);
          const revokedTokens = opts.revokeTokensByMachine?.(aliasCheck.value) ?? 0;
          const disconnectedPeers = opts.disconnectPeersByMachine?.(aliasCheck.value, "Remote machine removed") ?? 0;
          log.info("remote_machine_removed", {
            alias: aliasCheck.value,
            revokedTokens,
            disconnectedPeers,
          });
          return {
            ok: true,
            removed: true,
            alias: aliasCheck.value,
            revokedTokens,
            disconnectedPeers,
          };
        }

        case "set_enabled":
        case "machines.set_enabled": {
          assertMachinesEnabled("machines.set_enabled");
          const authProof = assertAuthorizedSettingsMutation(ctx, "machines.set_enabled", p._settingsAuth);
          const aliasCheck = validateRemoteMachineAlias(p.alias);
          if (!aliasCheck.ok) {
            throw makeRpcError("invalid_request", aliasCheck.error);
          }
          if (typeof p.enabled !== "boolean") {
            throw makeRpcError("invalid_request", "enabled must be a boolean");
          }
          const current = loadMachines();
          const idx = current.findIndex((m) => m.alias === aliasCheck.value);
          if (idx === -1) {
            throw makeRpcError("not_found", `Remote machine "${aliasCheck.value}" not found`);
          }
          const updated: RemoteMachineRecord = { ...current[idx]!, enabled: p.enabled };
          const next = [...current];
          next[idx] = updated;
          const saved = saveMachines(next, authProof);
          if (!saved.ok) {
            throw makeRpcError("persist_failed", saved.error);
          }
          const revokedTokens = !p.enabled
            ? (opts.revokeTokensByMachine?.(aliasCheck.value) ?? 0)
            : 0;
          const disconnectedPeers = !p.enabled
            ? (opts.disconnectPeersByMachine?.(aliasCheck.value, "Remote machine disabled") ?? 0)
            : 0;
          log.info("remote_machine_enabled_changed", {
            alias: aliasCheck.value,
            enabled: p.enabled,
            revokedTokens,
            disconnectedPeers,
          });
          return {
            ok: true,
            machine: redactRemoteMachine(updated, { remoteCaller: ctx.remoteCaller || ctx.isLoopback === false }),
            revokedTokens,
            disconnectedPeers,
          };
        }

        case "rotate_token":
        case "machines.rotate_token": {
          assertMachinesEnabled("machines.rotate_token");
          const authProof = assertAuthorizedSettingsMutation(ctx, "machines.rotate_token", p._settingsAuth);
          const aliasCheck = validateRemoteMachineAlias(p.alias);
          if (!aliasCheck.ok) {
            throw makeRpcError("invalid_request", aliasCheck.error);
          }
          const current = loadMachines();
          const idx = current.findIndex((m) => m.alias === aliasCheck.value);
          if (idx === -1) {
            throw makeRpcError("not_found", `Remote machine "${aliasCheck.value}" not found`);
          }
          const { plaintextToken, tokenHash } = mintRemoteMachineToken();
          const updated: RemoteMachineRecord = {
            ...current[idx]!,
            tokenHash,
          };
          const next = [...current];
          next[idx] = updated;
          const saved = saveMachines(next, authProof);
          if (!saved.ok) {
            throw makeRpcError("persist_failed", saved.error);
          }
          if (pendingRexPreviousAliasByAlias.has(updated.alias)) {
            await reconcileRexHostUpdateBestEffort({
              previousAlias: updated.alias,
              nextAlias: updated.alias,
            });
          }
          const revokedTokens = opts.revokeTokensByMachine?.(aliasCheck.value) ?? 0;
          const disconnectExisting = p.disconnectExisting !== false;
          const disconnectedPeers = disconnectExisting
            ? (opts.disconnectPeersByMachine?.(aliasCheck.value, "Remote machine token rotated") ?? 0)
            : 0;
          const provisioning = await provisionMachineWithHubConfig(updated, plaintextToken);
          log.info("remote_machine_token_rotated", {
            alias: aliasCheck.value,
            revokedTokens,
            disconnectedPeers,
            provisioned: provisioning.ok,
          });
          return {
            ok: true,
            machine: redactRemoteMachine(updated, { remoteCaller: ctx.remoteCaller || ctx.isLoopback === false }),
            plaintextToken,
            revokedTokens,
            disconnectedPeers,
            provisioning,
          };
        }

        default:
          throw makeRpcError("method_not_found", `Unknown machines RPC method: ${req.method}`);
      }
    },
  };
}
