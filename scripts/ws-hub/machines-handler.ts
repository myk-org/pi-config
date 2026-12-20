/**
 * Pluggable domain handler for `pi-ws-server`: remote machine pool (`machines` domain).
 *
 * Handles:
 * - Constant-time SHA-256 bearer-token authentication + optional source-IP verification
 * - Read-only `GET /api/machines` (redacting `tokenHash` always and `identityFile` for remote callers)
 * - Hub RPCs: `machines.list`, `machines.probe`, and trusted-caller-gated `machines.add`,
 *   `machines.remove`, `machines.rotate_token`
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
  getRemoteMachineBackend,
  getSetting,
  isRemoteMachinesEnabled,
  updateSetting,
} from "../../extensions/orchestrator/project-settings.ts";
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
  buildRemoteAttachCommand,
  buildRemoteMachineImageStatusView,
  mintRemoteMachineToken,
  normalizeRemoteMachineEntry,
  normalizeRemoteMachinesList,
  probeRemoteMachine,
  provisionRemoteHubConfig,
  readRemoteMachineImageStatuses,
  redactRemoteMachine,
  resolveEffectiveMachineTransport,
  resolveHubProbeUrlForRemote,
  syncRemotePodmanImage,
  updateRemoteMachineImageStatus,
  validateRemoteMachineAlias,
  verifyMachineSourceIp,
  verifyMachineToken,
  verifyStaticHubToken as verifyStaticHubTokenDigest,
  type ProvisionRemoteHubConfigResult,
  type RedactedRemoteMachineRecord,
  type RemoteMachineImageStatus,
  type RemoteMachineProbeResult,
  type RemoteMachineRecord,
  type RemoteMachineTransport,
  type SyncRemotePodmanImageResult,
} from "../../extensions/shared/remote-machines.ts";
import {
  buildRexAttachPlan,
  buildRexRecommendation,
  executeRexAttach,
  formatRexSshTarget,
  probeLocalRex,
  probeRemoteMachineViaRex,
  probeRexBothEnds,
  provisionRemoteHubConfigViaRex,
  rexBlockProcessStatus,
  rexCaptureBlock,
  type RexDeps,
  type RexRecommendation,
} from "../../extensions/shared/rex-remote.ts";
import type { WsHubRpcRequestMessage } from "../../extensions/shared/ws-hub-protocol.ts";
import type { WsHubDomainHandler, WsHubHttpContext, WsHubRpcContext } from "./hub.ts";
import type { SessionsDomainHandler } from "./sessions-handler.ts";

const log = createLogger("pi-ws-machines");

export interface MachineListEntry extends RedactedRemoteMachineRecord {
  activePeers: number;
  effectiveTransport: RemoteMachineTransport;
  imageStatus?: RemoteMachineImageStatus;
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
  /** Optional custom writer (tests). Defaults to global `remote_machines` setting via `updateSetting`. */
  saveMachines?: (machines: RemoteMachineRecord[]) => { ok: true } | { ok: false; error: string };
  /** Optional override for `probeRemoteMachine` (SSH, tests). */
  probeMachineFn?: (machine: RemoteMachineRecord, hubProbeUrl: string) => Promise<RemoteMachineProbeResult>;
  /** Optional override for `probeRemoteMachineViaRex` (Rex, tests). */
  probeRexMachineFn?: (machine: RemoteMachineRecord, hubProbeUrl: string) => Promise<RemoteMachineProbeResult>;
  /** Optional override for `syncRemotePodmanImage` (tests). */
  syncImageFn?: (machine: RemoteMachineRecord) => Promise<SyncRemotePodmanImageResult>;
  /** Optional override for resolving the target Podman peer image tag (tests). */
  resolveTargetImage?: () => TargetPeerImage | null;
  /** Optional custom path for persisted remote machine image sync/probe status (tests). */
  imageStatusPath?: string;
  /** Optional override for `provisionRemoteHubConfig` (SSH, tests). */
  provisionMachineFn?: (
    machine: RemoteMachineRecord,
    hubWsUrl: string,
    hubToken: string,
  ) => Promise<ProvisionRemoteHubConfigResult>;
  /** Optional override for `provisionRemoteHubConfigViaRex` (Rex, tests). */
  provisionRexMachineFn?: (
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
  /** Optional backend override (tests). Defaults to global `remote_machine_backend` setting. */
  getBackend?: () => RemoteMachineTransport;
  /** Optional injectable Rex runner/env deps (tests). */
  rexDeps?: RexDeps;
  /** Optional override for `resolveTargetPeerImageAsync` when probing Podman machines via Rex (tests). */
  resolveTargetPeerImage?: typeof resolveTargetPeerImageAsync;
}

export interface MachinesDomainHandler extends WsHubDomainHandler {
  readonly domain: "machines";
  isEnabled(): boolean;
  getBackend(): RemoteMachineTransport;
  getRexRecommendation(): RexRecommendation | null;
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

function defaultSaveMachines(machines: RemoteMachineRecord[]): { ok: true } | { ok: false; error: string } {
  const res = updateSetting(process.cwd(), "global", "remote_machines", machines);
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
  const probeFn =
    opts.probeMachineFn ??
    ((machine: RemoteMachineRecord, hubProbeUrl: string) => {
      const baseImage = defaultLoadPodmanBaseImage();
      return probeRemoteMachine(machine, hubProbeUrl, {
        minPiVersion: MIN_PI_VERSION,
        ...(baseImage ? { baseImage } : {}),
        logger: log,
      });
    });
  const resolvePeerImageFn = opts.resolveTargetPeerImage ?? resolveTargetPeerImageAsync;
  const probeRexFn =
    opts.probeRexMachineFn ??
    (async (machine: RemoteMachineRecord, hubProbeUrl: string) => {
      let podmanImage: string | undefined;
      if (machine.backend === "podman") {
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
            backend: machine.backend,
            transport: "rex" as const,
            sshOk: false,
            backendOk: false,
            reverseHubOk: false,
            hubProbeUrl,
            versions: {},
            errors: [`Failed to resolve content-hashed Podman peer image for Rex probe on "${machine.alias}": ${detail}`],
            latencyMs: 0,
          };
        }
      }
      return await probeRemoteMachineViaRex(machine, hubProbeUrl, {
        ...rexDeps,
        minPiVersion: MIN_PI_VERSION,
        ...(podmanImage ? { podmanImage } : {}),
      });
    });
  const syncImageFn =
    opts.syncImageFn ??
    ((machine: RemoteMachineRecord) => {
      const baseImage = defaultLoadPodmanBaseImage();
      return syncRemotePodmanImage(machine, {
        minPiVersion: MIN_PI_VERSION,
        ...(baseImage ? { baseImage } : {}),
        logger: log,
      });
    });
  const provisionFn =
    opts.provisionMachineFn ??
    ((machine: RemoteMachineRecord, hubWsUrl: string, hubToken: string) =>
      provisionRemoteHubConfig(machine, hubWsUrl, hubToken, { logger: log }));
  const provisionRexFn =
    opts.provisionRexMachineFn ??
    ((machine: RemoteMachineRecord, hubWsUrl: string, hubToken: string) =>
      provisionRemoteHubConfigViaRex(machine, hubWsUrl, hubToken, rexDeps));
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
  const getBackendFn =
    opts.getBackend ??
    (() => {
      clearSettingsCache();
      return getRemoteMachineBackend(process.cwd());
    });

  function getRexRecommendation(): RexRecommendation | null {
    const enabled = isEnabledFn();
    const backend = getBackendFn();
    if (!enabled || backend !== "ssh") return null;
    const machines = loadMachines();
    const sampleTarget = machines.length > 0 ? formatRexSshTarget(machines[0]!) : null;
    return buildRexRecommendation({ enabled, backend, target: sampleTarget });
  }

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
    const effTransport = resolveEffectiveMachineTransport(machine, getBackendFn());
    if (effTransport === "rex") {
      return await provisionRexFn(machine, wsTarget.wsUrl, token);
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

  function countActivePeersByMachine(): Map<string, number> {
    const counts = new Map<string, number>();
    const sessions = opts.sessionsHandler?.getSessions({ remoteCaller: false }) ?? [];
    for (const session of sessions) {
      if (session.remote === true && session.machine) {
        counts.set(session.machine, (counts.get(session.machine) ?? 0) + 1);
      }
    }
    return counts;
  }

  const inFlightImageSyncs = new Map<string, Promise<SyncRemotePodmanImageResult>>();

  function listMachines(listOpts: { remoteCaller?: boolean; targetTag?: string | null } = {}): MachineListEntry[] {
    const machines = loadMachines();
    const peerCounts = countActivePeersByMachine();
    const globalBackend = getBackendFn();
    const persistedStatuses = readRemoteMachineImageStatuses(opts.imageStatusPath);
    const targetTag =
      listOpts.targetTag !== undefined
        ? listOpts.targetTag
        : machines.some((m) => m.backend === "podman")
          ? resolveTargetImageTag()
          : null;
    return machines.map((m) => ({
      ...redactRemoteMachine(m, { remoteCaller: listOpts.remoteCaller }),
      activePeers: peerCounts.get(m.alias) ?? 0,
      effectiveTransport: resolveEffectiveMachineTransport(m, globalBackend),
      ...(m.backend === "podman"
        ? {
            imageStatus: buildRemoteMachineImageStatusView(m.alias, targetTag, persistedStatuses, {
              remoteCaller: listOpts.remoteCaller,
            }),
          }
        : {}),
    }));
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
    if (machine.backend !== "podman") {
      throw makeRpcError(
        "invalid_request",
        `Remote machine "${machine.alias}" uses backend "${machine.backend}", not "podman".`,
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

  return {
    domain: "machines",

    isEnabled: () => isEnabledFn(),
    getBackend: () => getBackendFn(),
    getRexRecommendation,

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
      const backend = getBackendFn();
      const rexRecommendation = getRexRecommendation();
      const isRemote = ctx.remoteCaller || ctx.isLoopback === false;
      const podmanTargetImage = resolveTargetImageTag();
      const machines = listMachines({ remoteCaller: isRemote, targetTag: podmanTargetImage });
      const wsRes = resolveHubWsUrl();
      const inRex = Boolean(resolveLiveCallerRexBlock());
      return {
        enabled,
        backend,
        rexRecommendation,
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
      const backend = getBackendFn();
      const rexRecommendation = getRexRecommendation();
      const isRemote = ctx.remoteCaller || ctx.isLoopback === false;
      const wsRes = resolveHubWsUrl();
      const inRex = Boolean(resolveLiveCallerRexBlock());
      const podmanTargetImage = resolveTargetImageTag();
      sendJson(res, 200, {
        enabled,
        backend,
        rexRecommendation,
        podmanTargetImage,
        machines: listMachines({ remoteCaller: isRemote, targetTag: podmanTargetImage }),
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
          const backend = getBackendFn();
          const rexRecommendation = getRexRecommendation();
          const isRemote = ctx.remoteCaller || ctx.isLoopback === false;
          const wsRes = resolveHubWsUrl();
          const inRex = Boolean(resolveLiveCallerRexBlock({ callerSessionId: ctx.callerSessionId }));
          const podmanTargetImage = resolveTargetImageTag();
          return {
            enabled,
            backend,
            rexRecommendation,
            podmanTargetImage,
            machines: listMachines({ remoteCaller: isRemote, targetTag: podmanTargetImage }),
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
          const bind = opts.getHubBind?.() ?? "127.0.0.1";
          const port = opts.getHubPort?.() ?? 19192;
          const probeTarget = resolveHubProbeUrlForRemote({ bind, port });
          const hubProbeUrl = probeTarget.ok ? probeTarget.probeUrl : `http://${bind}:${port}/api/health`;
          const effTransport = resolveEffectiveMachineTransport(machine, getBackendFn());
          const probeStartedAt = new Date().toISOString();
          const probeRes =
            effTransport === "rex" ? await probeRexFn(machine, hubProbeUrl) : await probeFn(machine, hubProbeUrl);
          if (machine.backend === "podman") {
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
                  : probeRes.sshOk && Boolean(probeRes.versions.podman)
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
                      : probeRes.sshOk && Boolean(probeRes.versions.podman)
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

        case "set_transport":
        case "machines.set_transport": {
          assertMachinesEnabled("machines.set_transport");
          assertTrustedCaller(ctx, "machines.set_transport");
          const aliasCheck = validateRemoteMachineAlias(p.alias);
          if (!aliasCheck.ok) {
            throw makeRpcError("invalid_request", aliasCheck.error);
          }
          const rawTransport = p.transport;
          let nextTransport: RemoteMachineTransport | undefined;
          if (rawTransport !== undefined && rawTransport !== null && rawTransport !== "") {
            if (rawTransport !== "ssh" && rawTransport !== "rex") {
              throw makeRpcError("invalid_request", 'transport must be "ssh", "rex", or null');
            }
            nextTransport = rawTransport;
          }
          const current = loadMachines();
          const idx = current.findIndex((m) => m.alias === aliasCheck.value);
          if (idx === -1) {
            throw makeRpcError("not_found", `Remote machine "${aliasCheck.value}" not found`);
          }
          const updated: RemoteMachineRecord = { ...current[idx]! };
          if (nextTransport) updated.transport = nextTransport;
          else delete updated.transport;
          const next = [...current];
          next[idx] = updated;
          const saved = saveMachines(next);
          if (!saved.ok) {
            throw makeRpcError("persist_failed", saved.error);
          }
          log.info("remote_machine_transport_changed", {
            alias: aliasCheck.value,
            transport: nextTransport ?? null,
          });
          const globalBackend = getBackendFn();
          return {
            ok: true,
            machine: {
              ...redactRemoteMachine(updated, { remoteCaller: ctx.remoteCaller || ctx.isLoopback === false }),
              effectiveTransport: resolveEffectiveMachineTransport(updated, globalBackend),
            },
          };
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
            const bothEnds = await probeRexBothEnds(machine, rexDeps);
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
          const isRemote = ctx.remoteCaller || ctx.isLoopback === false;
          const effTransport = resolveEffectiveMachineTransport(machine, getBackendFn());
          if (effTransport === "rex") {
            const liveRexBlock = isRemote
              ? null
              : resolveLiveCallerRexBlock({
                  explicitBlock: "rexBlock" in p ? p.rexBlock : undefined,
                  callerSessionId: ctx.callerSessionId,
                });
            const plan = buildRexAttachPlan(machine, {
              containerName: typeof p.containerName === "string" ? p.containerName : undefined,
              workspaceDir: typeof p.workspaceDir === "string" ? p.workspaceDir : undefined,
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
              return { ok: execRes.ok, transport: "rex", plan, ...(execRes.ok ? {} : { error: execRes.error }) };
            }
            return { ok: true, transport: "rex", plan };
          }
          const targetMachine = isRemote ? { ...machine, identityFile: undefined } : machine;
          const sshCmd = buildRemoteAttachCommand(targetMachine, {
            containerName: typeof p.containerName === "string" ? p.containerName : undefined,
            workspaceDir: typeof p.workspaceDir === "string" ? p.workspaceDir : undefined,
          });
          return {
            ok: true,
            transport: "ssh",
            plan: {
              mode: "ssh" as const,
              inRex: false,
              rexBlock: null,
              command: sshCmd,
            },
          };
        }

        case "add":
        case "machines.add": {
          assertMachinesEnabled("machines.add");
          assertTrustedCaller(ctx, "machines.add");
          const { plaintextToken, tokenHash } = mintRemoteMachineToken();
          const normalized = normalizeRemoteMachineEntry({
            alias: p.alias,
            host: p.host,
            port: p.port ?? DEFAULT_SSH_PORT,
            user: p.user,
            ...(p.identityFile !== undefined ? { identityFile: p.identityFile } : {}),
            backend: p.backend,
            ...(p.transport !== undefined ? { transport: p.transport } : {}),
            maxPeers: p.maxPeers ?? DEFAULT_REMOTE_MAX_PEERS,
            enabled: p.enabled ?? true,
            tokenHash,
            ...(p.verifySourceIp !== undefined ? { verifySourceIp: p.verifySourceIp } : {}),
            createdAt: new Date().toISOString(),
          });
          if (!normalized.ok) {
            throw makeRpcError("invalid_request", normalized.error);
          }
          const current = loadMachines();
          if (current.some((m) => m.alias === normalized.value.alias)) {
            throw makeRpcError("conflict", `Remote machine "${normalized.value.alias}" already exists`);
          }
          const saved = saveMachines([...current, normalized.value]);
          if (!saved.ok) {
            throw makeRpcError("persist_failed", saved.error);
          }
          const isRemote = ctx.remoteCaller || ctx.isLoopback === false;
          const hubToken = ensureHubTokenFn();
          const provisioning = await provisionMachineWithHubConfig(normalized.value, plaintextToken);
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
            plaintextToken,
            ...(!isRemote ? { hubToken } : {}),
            provisioning,
          };
        }

        case "sync":
        case "machines.sync": {
          assertMachinesEnabled("machines.sync");
          assertTrustedCaller(ctx, "machines.sync");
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
          const saved = saveMachines(next);
          if (!saved.ok) {
            throw makeRpcError("persist_failed", saved.error);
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
          assertTrustedCaller(ctx, "machines.remove");
          const aliasCheck = validateRemoteMachineAlias(p.alias);
          if (!aliasCheck.ok) {
            throw makeRpcError("invalid_request", aliasCheck.error);
          }
          const current = loadMachines();
          const next = current.filter((m) => m.alias !== aliasCheck.value);
          if (next.length === current.length) {
            throw makeRpcError("not_found", `Remote machine "${aliasCheck.value}" not found`);
          }
          const saved = saveMachines(next);
          if (!saved.ok) {
            throw makeRpcError("persist_failed", saved.error);
          }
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
          assertTrustedCaller(ctx, "machines.set_enabled");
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
          const saved = saveMachines(next);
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
          assertTrustedCaller(ctx, "machines.rotate_token");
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
          const saved = saveMachines(next);
          if (!saved.ok) {
            throw makeRpcError("persist_failed", saved.error);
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
