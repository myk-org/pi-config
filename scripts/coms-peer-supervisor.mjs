/**
 * Coms peer supervisor.
 *
 * A headless peer (`pi --mode rpc`) exits as soon as its stdin closes, so SOMETHING has to hold the
 * pipe. That something is this supervisor: it stays alive for the peer's whole life, records both
 * pids so the peer can be managed later, and kills the child when it is itself told to stop.
 *
 * Supports both native host processes (`--sandbox off`, default) and opt-in rootless Podman
 * containers (`--sandbox podman --image <tag>`).
 *
 * There is deliberately no lifetime: a peer lives until someone kills it.
 *
 *   node coms-peer-supervisor.mjs <cname> [--project <p>] [--cwd <dir>] [--purpose <text>]
 *     [--session <id|path>] [--provider <p>] [--model <m>] [--agent-dir <dir>]
 *     [--sandbox <off|podman>] [--image <tag>] [--cpus <n>] [--memory <str>] [--pids-limit <n>]
 *
 * State: persisted in `pi-ws-server` (`POST /api/coms/supervision`, zero local disk IPC).
 */
import { execFile, execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLoggerCore } from "../extensions/shared/logger-core.mjs";
import { extractAgentDirFromArgv, normalizeAgentDir } from "../extensions/shared/pi-agent-dir-parser.mjs";
import {
  DEFAULT_PI_WS_HOST,
  buildPeerContainerName,
  buildPodmanRunArgs,
  fetchHostPiWsSupervisionRecord,
  isPidAlive,
  isSelinuxEnforcing,
  isValidPeerContainerName,
  isValidPeerModelToken,
  mintHostPiWsPeerToken,
  parseSupervisorPodmanFlags,
  prepareSandboxAgentDir,
  prepareSandboxWorkspace,
  prepareWorkspaceProjectDataMountpoint,
  prepareWorkspaceProjectMemoryMountpoint,
  releaseHostPiWsSpawnSlot,
  requestHostPiWsPeerShutdown,
  reserveHostPiWsSpawnSlot,
  resolveCodexPeerLogin,
  resolveHostGlobalDataDir,
  resolveHostGlobalGitignore,
  resolveHostGlobalMemoryDir,
  resolveHostPiWsTarget,
  resolveHostPidashTarget,
  resolveHostProjectDataDir,
  resolveHostProjectMemoryDir,
  resolveHostQodoDir,
  resolveHostQodoLauncher,
  resolvePackageRoot,
  resolveSandboxBaseDir,
  revokeHostPiWsPeerToken,
  stageHostGlobalGitignoreForPodman,
  upsertHostPiWsSupervisionRecord,
  validatePodmanWsHubBind,
  writeGitconfigSeed,
} from "./podman-peer-image.mjs";

/** Exit code emitted by supervised COMS peers requesting a clean `--continue` reload restart (matches WS_HUB_PEER_RELOAD_EXIT_CODE). */
export const PEER_RELOAD_EXIT_CODE = 75;

/** Minimum allowed hub lease window (10s) to avoid false kills on brief reconnects. */
export const MIN_HUB_LEASE_MS = 10_000;

/** Filename of the per-launch ownership marker stored inside `~/.pi/sandboxes/<containerName>`. */
export const SANDBOX_OWNER_MARKER = ".peer-owner";

/**
 * Record the active supervisor instance ID inside a sandbox directory so an older
 * supervisor exiting after replacement never deletes its successor's active sandbox.
 *
 * @param {string} sandboxDir
 * @param {string} instanceId
 * @returns {boolean}
 */
export function writeSandboxOwnerMarker(sandboxDir, instanceId) {
  if (typeof sandboxDir !== "string" || !sandboxDir.trim() || typeof instanceId !== "string" || !instanceId.trim()) {
    return false;
  }
  try {
    fs.writeFileSync(path.join(sandboxDir, SANDBOX_OWNER_MARKER), `${instanceId.trim()}\n`, { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Check whether `sandboxDir` still carries the ownership marker matching `instanceId`.
 * Fails closed (`false`) if the marker is missing, unreadable, or owned by another instance.
 *
 * @param {string} sandboxDir
 * @param {string} instanceId
 * @returns {boolean}
 */
export function isSandboxOwnedByInstance(sandboxDir, instanceId) {
  if (typeof sandboxDir !== "string" || !sandboxDir.trim() || typeof instanceId !== "string" || !instanceId.trim()) {
    return false;
  }
  try {
    const current = fs.readFileSync(path.join(sandboxDir, SANDBOX_OWNER_MARKER), "utf8").trim();
    return current === instanceId.trim();
  } catch {
    return false;
  }
}

/**
 * Safely remove a local Podman peer's sandbox directory (`~/.pi/sandboxes/<containerName>`).
 * Strictly refuses any path that is not a direct child of `sandboxBaseDir` whose basename
 * matches a valid `containerName` (`isValidPeerContainerName`), and when `expectedOwnerInstanceId`
 * is provided refuses deletion unless `.peer-owner` still matches that instance ID. Falls back to
 * `podman unshare rm -rf` when rootless Podman subuid-owned files cannot be unlinked directly.
 * Never throws.
 *
 * @param {string} sandboxDir
 * @param {string} containerName
 * @param {{
 *   sandboxBaseDir?: string;
 *   expectedOwnerInstanceId?: string | null;
 *   logger?: { debug?: Function; info?: Function; warn?: Function } | null;
 *   rmSync?: typeof fs.rmSync;
 *   existsSync?: typeof fs.existsSync;
 *   execFileSync?: typeof execFileSync;
 * }} [opts]
 * @returns {{ ok: boolean; removed: boolean; usedUnshare: boolean; reason?: string }}
 */
export function removeValidatedSandboxDir(sandboxDir, containerName, opts = {}) {
  const logger = opts.logger ?? null;
  const sandboxBaseDir = path.resolve(opts.sandboxBaseDir ?? resolveSandboxBaseDir());
  const rmSyncFn = opts.rmSync ?? fs.rmSync;
  const existsSyncFn = opts.existsSync ?? fs.existsSync;
  const execFileSyncFn = opts.execFileSync ?? execFileSync;
  const expectedOwnerInstanceId =
    typeof opts.expectedOwnerInstanceId === "string" && opts.expectedOwnerInstanceId.trim()
      ? opts.expectedOwnerInstanceId.trim()
      : null;

  if (typeof sandboxDir !== "string" || !sandboxDir.trim() || !isValidPeerContainerName(containerName)) {
    logger?.warn?.("podman_sandbox_cleanup_rejected", {
      sandboxDir: typeof sandboxDir === "string" ? sandboxDir : null,
      containerName: typeof containerName === "string" ? containerName : null,
      reason: "invalid_args",
    });
    return { ok: false, removed: false, usedUnshare: false, reason: "invalid_args" };
  }

  const resolvedDir = path.resolve(sandboxDir);
  const expectedDir = path.join(sandboxBaseDir, containerName);
  if (
    resolvedDir !== expectedDir ||
    path.dirname(resolvedDir) !== sandboxBaseDir ||
    path.basename(resolvedDir) !== containerName
  ) {
    logger?.warn?.("podman_sandbox_cleanup_rejected", {
      sandboxDir: resolvedDir,
      sandboxBaseDir,
      containerName,
      reason: "path_outside_sandbox_base",
    });
    return { ok: false, removed: false, usedUnshare: false, reason: "path_outside_sandbox_base" };
  }

  if (expectedOwnerInstanceId && !isSandboxOwnedByInstance(resolvedDir, expectedOwnerInstanceId)) {
    logger?.info?.("podman_sandbox_cleanup_skipped_not_owner", {
      containerName,
      sandboxDir: resolvedDir,
    });
    return { ok: true, removed: false, usedUnshare: false, reason: "not_owner" };
  }

  let rmErr = null;
  try {
    rmSyncFn(resolvedDir, { recursive: true, force: true });
  } catch (err) {
    rmErr = err;
  }

  let stillExists = false;
  try {
    stillExists = Boolean(existsSyncFn(resolvedDir));
  } catch {
    stillExists = true;
  }

  if (!rmErr && !stillExists) {
    logger?.debug?.("podman_sandbox_dir_removed", { containerName, sandboxDir: resolvedDir, usedUnshare: false });
    return { ok: true, removed: true, usedUnshare: false };
  }

  const errCode = rmErr && typeof rmErr === "object" && "code" in rmErr ? rmErr.code : null;
  const shouldTryUnshare = stillExists || errCode === "EACCES" || errCode === "EPERM" || errCode === "ENOTEMPTY";
  if (shouldTryUnshare) {
    try {
      execFileSyncFn("podman", ["unshare", "rm", "-rf", "--", resolvedDir], {
        stdio: "ignore",
        timeout: 15_000,
      });
    } catch (unshareErr) {
      logger?.warn?.("podman_sandbox_dir_unshare_cleanup_failed", {
        containerName,
        sandboxDir: resolvedDir,
        rmError: rmErr instanceof Error ? rmErr.message : (rmErr ? String(rmErr) : null),
        error: unshareErr instanceof Error ? unshareErr.message : String(unshareErr),
      });
    }
    try {
      stillExists = Boolean(existsSyncFn(resolvedDir));
    } catch {
      stillExists = true;
    }
    if (!stillExists) {
      logger?.debug?.("podman_sandbox_dir_removed", { containerName, sandboxDir: resolvedDir, usedUnshare: true });
      return { ok: true, removed: true, usedUnshare: true };
    }
  }

  logger?.warn?.("podman_sandbox_dir_cleanup_failed", {
    containerName,
    sandboxDir: resolvedDir,
    error: rmErr instanceof Error ? rmErr.message : (rmErr ? String(rmErr) : "directory still exists after cleanup"),
  });
  return { ok: false, removed: false, usedUnshare: shouldTryUnshare, reason: "cleanup_failed" };
}

/**
 * Derive an HTTP(S) `/api/health` URL from a `ws://`, `wss://`, `http://`, or `https://` hub URL
 * and probe it with a bounded timeout. Returns `true` iff `pi-ws-server` responds `status: "ok"`.
 */
export function probeHubHealthUrl(hubUrl, timeoutMs = 4_000) {
  return new Promise((resolve) => {
    let parsed;
    try {
      const normalized = String(hubUrl || "").trim()
        .replace(/^wss:/i, "https:")
        .replace(/^ws:/i, "http:");
      parsed = new URL("/api/health", normalized);
    } catch {
      resolve(false);
      return;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      resolve(false);
      return;
    }
    const transport = parsed.protocol === "https:" ? https : http;
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    const req = transport.request(
      {
        hostname: parsed.hostname.replace(/^\[|\]$/g, ""),
        port: parsed.port ? Number(parsed.port) : (parsed.protocol === "https:" ? 443 : 80),
        path: parsed.pathname,
        method: "GET",
        timeout: timeoutMs,
        agent: false,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          if (body.length < 8192) body += chunk;
        });
        res.on("end", () => {
          try {
            const json = JSON.parse(body);
            finish(res.statusCode === 200 && json?.service === "pi-ws-server" && json?.status === "ok");
          } catch {
            finish(false);
          }
        });
      },
    );
    req.on("error", () => finish(false));
    req.on("timeout", () => {
      try { req.destroy(); } catch {}
      finish(false);
    });
    req.end();
  });
}

/**
 * Orphan lease watchdog for remote supervised peers (`--hub-lease-ms`).
 *
 * Probes hub liveness periodically; on failure, retries with exponential backoff so transient
 * network drops recover cleanly, and triggers `onLeaseExpired` if the hub stays unreachable
 * past `leaseMs`.
 *
 * @param {object} opts
 * @param {number} opts.leaseMs
 * @param {() => Promise<boolean> | boolean} opts.probeHub
 * @param {(info: { unreachableForMs: number; consecutiveFailures: number }) => void} opts.onLeaseExpired
 * @param {number} [opts.healthyIntervalMs]
 * @param {number} [opts.initialBackoffMs]
 * @param {number} [opts.maxBackoffMs]
 * @param {() => number} [opts.now]
 * @param {{ info?: (ev: string, meta?: any) => void; warn?: (ev: string, meta?: any) => void; debug?: (ev: string, meta?: any) => void } | null} [opts.logger]
 */
export function createHubLeaseWatchdog({
  leaseMs,
  probeHub,
  onLeaseExpired,
  healthyIntervalMs = undefined,
  initialBackoffMs = 2_000,
  maxBackoffMs = 30_000,
  now = Date.now,
  logger = null,
}) {
  const effectiveLeaseMs = Number.isFinite(leaseMs) && leaseMs > 0 ? Math.floor(leaseMs) : 0;
  const effectiveHealthyMs =
    healthyIntervalMs !== undefined
      ? Math.max(50, Math.floor(healthyIntervalMs))
      : Math.min(30_000, Math.max(2_000, Math.floor(effectiveLeaseMs / 4)));
  const effectiveInitialBackoff = Math.max(50, Math.floor(initialBackoffMs));
  const effectiveMaxBackoff = Math.max(effectiveInitialBackoff, Math.floor(maxBackoffMs));

  let stopped = false;
  let timer = null;
  let firstUnreachableAt = null;
  let consecutiveFailures = 0;
  let backoffMs = effectiveInitialBackoff;
  let inFlight = false;

  const clearTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const schedule = (delayMs) => {
    if (stopped) return;
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      void tick();
    }, Math.max(10, Math.floor(delayMs)));
    timer.unref?.();
  };

  const tick = async () => {
    if (stopped || inFlight || effectiveLeaseMs <= 0) return;
    inFlight = true;
    let reachable = false;
    try {
      reachable = Boolean(await probeHub());
    } catch {
      reachable = false;
    } finally {
      inFlight = false;
    }
    if (stopped) return;

    if (reachable) {
      if (consecutiveFailures > 0) {
        logger?.info?.("hub_lease_recovered", {
          consecutiveFailures,
          unreachableForMs: firstUnreachableAt !== null ? Math.max(0, now() - firstUnreachableAt) : 0,
        });
      }
      firstUnreachableAt = null;
      consecutiveFailures = 0;
      backoffMs = effectiveInitialBackoff;
      schedule(effectiveHealthyMs);
      return;
    }

    const currentNow = now();
    if (firstUnreachableAt === null) {
      firstUnreachableAt = currentNow;
    }
    consecutiveFailures += 1;
    const unreachableForMs = Math.max(0, currentNow - firstUnreachableAt);
    if (unreachableForMs >= effectiveLeaseMs) {
      stopped = true;
      clearTimer();
      logger?.warn?.("hub_lease_expired", {
        leaseMs: effectiveLeaseMs,
        unreachableForMs,
        consecutiveFailures,
      });
      onLeaseExpired({ unreachableForMs, consecutiveFailures });
      return;
    }

    const remainingMs = Math.max(10, effectiveLeaseMs - unreachableForMs);
    const delay = Math.min(backoffMs, remainingMs);
    backoffMs = Math.min(backoffMs * 2, effectiveMaxBackoff);
    logger?.debug?.("hub_lease_probe_failed_retrying", {
      consecutiveFailures,
      unreachableForMs,
      nextRetryMs: delay,
    });
    schedule(delay);
  };

  return {
    start() {
      if (stopped || effectiveLeaseMs <= 0) return;
      schedule(effectiveHealthyMs);
    },
    stop() {
      stopped = true;
      clearTimer();
    },
    tick,
  };
}

/**
 * Manage a Podman peer's WS hub bearer token across initial startup, reloads, and concurrent
 * shutdown so an in-flight mint never leaves an unrevoked token behind on `pi-ws-server`.
 *
 * @param {object} opts
 * @param {() => any | Promise<any>} opts.resolveTarget
 * @param {(target: any) => { ok: boolean; error?: string }} [opts.validateBind]
 * @param {(target: any, bindCheck: { ok: boolean; error?: string }) => void} [opts.onInvalidBind]
 * @param {(target: any) => Promise<{ tokenId: string; token: string } | null> | { tokenId: string; token: string } | null} opts.mintToken
 * @param {(target: any, tokenId: string) => Promise<boolean> | boolean} opts.revokeToken
 * @param {() => boolean} opts.isShuttingDown
 * @param {(target: any, minted: { tokenId: string; token: string }) => void} [opts.onTokenMinted]
 * @param {() => void} [opts.onTokenCleared]
 * @param {number} [opts.revokeTimeoutMs]
 * @param {{ info?: (ev: string, meta?: any) => void; warn?: (ev: string, meta?: any) => void; error?: (ev: string, meta?: any) => void } | null} [opts.logger]
 * @param {string} [opts.containerName]
 */
export function createWsHubTokenLifecycle({
  resolveTarget,
  validateBind = undefined,
  onInvalidBind = undefined,
  mintToken,
  revokeToken,
  isShuttingDown,
  onTokenMinted = undefined,
  onTokenCleared = undefined,
  revokeTimeoutMs = 2_000,
  logger = null,
  containerName = "",
}) {
  let wsHubTarget = null;
  let mintedWsToken = null;
  /** @type {Promise<{ wsHubTarget: any; mintedWsToken: { tokenId: string; token: string } } | null> | null} */
  let mintInFlight = null;
  /** @type {Promise<boolean> | null} */
  let revokeTokenPromise = null;
  let revokedDuringMint = false;

  const revokeTargetToken = (target, tokenId, timeoutMs = revokeTimeoutMs) =>
    new Promise((resolve) => {
      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ok);
      };
      const timer = setTimeout(() => done(false), timeoutMs);
      timer.unref?.();
      Promise.resolve()
        .then(() => revokeToken(target, tokenId))
        .then((ok) => done(Boolean(ok)))
        .catch(() => done(false));
    });

  const ensureToken = async () => {
    onTokenCleared?.();
    wsHubTarget = null;
    mintedWsToken = null;
    revokedDuringMint = false;
    if (isShuttingDown()) return null;

    const run = (async () => {
      try {
        const target = await resolveTarget();
        if (!target || isShuttingDown()) return null;
        if (validateBind) {
          const bindCheck = validateBind(target);
          if (!bindCheck.ok) {
            onInvalidBind?.(target, bindCheck);
            return null;
          }
        }
        const minted = await mintToken(target);
        if (!minted) {
          logger?.warn?.("podman_ws_hub_token_mint_failed", { containerName, port: target.port });
          return null;
        }
        if (isShuttingDown()) {
          // Shutdown began while the mint call was in flight: revoke immediately and discard.
          if (minted.tokenId) {
            revokedDuringMint = await revokeTargetToken(target, minted.tokenId, revokeTimeoutMs);
          }
          return null;
        }
        wsHubTarget = target;
        mintedWsToken = minted;
        onTokenMinted?.(target, minted);
        logger?.info?.("podman_ws_hub_token_minted", {
          containerName,
          port: target.port,
          tokenId: minted.tokenId,
        });
        return { wsHubTarget: target, mintedWsToken: minted };
      } catch (err) {
        logger?.warn?.("podman_ws_hub_probe_failed", { containerName, error: err?.message ?? String(err) });
        wsHubTarget = null;
        mintedWsToken = null;
        return null;
      }
    })();

    mintInFlight = run;
    try {
      return await run;
    } finally {
      if (mintInFlight === run) mintInFlight = null;
    }
  };

  const revokeIfNeeded = (timeoutMs = revokeTimeoutMs) => {
    if (revokeTokenPromise) return revokeTokenPromise;
    if (!mintInFlight && (!wsHubTarget || !mintedWsToken?.tokenId)) return Promise.resolve(false);
    const pending = (async () => {
      try {
        const deadline = Date.now() + timeoutMs;
        if (mintInFlight) {
          let timer = null;
          await Promise.race([
            mintInFlight.catch(() => null),
            new Promise((resolve) => {
              timer = setTimeout(resolve, timeoutMs);
              timer.unref?.();
            }),
          ]);
          if (timer) clearTimeout(timer);
        }
        if (!wsHubTarget || !mintedWsToken?.tokenId) {
          const didRevoke = revokedDuringMint;
          revokedDuringMint = false;
          return didRevoke;
        }
        const target = wsHubTarget;
        const tokenId = mintedWsToken.tokenId;
        mintedWsToken = null;
        onTokenCleared?.();
        return await revokeTargetToken(target, tokenId, Math.max(1, deadline - Date.now()));
      } finally {
        // Clear after settling so tokens minted on subsequent reload cycles can also be revoked.
        if (revokeTokenPromise === pending) revokeTokenPromise = null;
      }
    })();
    revokeTokenPromise = pending;
    return pending;
  };

  return {
    ensureToken,
    revokeIfNeeded,
    getState: () => ({ wsHubTarget, mintedWsToken }),
  };
}

/**
 * Execute one Podman peer exit-75 reload cycle:
 * 1. Remove the exited container (retrying once after a short delay if initial removal fails).
 *    Abort cleanly on failure instead of hitting a Podman container-name conflict.
 * 2. Revoke the previous WS hub token.
 * 3. Verify supervisor ownership and resolve resumed session (or `--continue` / `PI_PEER_CONTINUE=1`).
 * 4. Re-run `prepareSandboxAgentDir`, re-mint the WS token, build Podman run args, and launch replacement
 *    (retrying a transient launch failure once after `retryDelayMs` before revoking the token and aborting).
 *
 * @param {object} opts
 * @param {string} opts.containerName
 * @param {string} opts.cname
 * @param {string} opts.project
 * @param {string | null} [opts.fallbackSession]
 * @param {() => boolean | Promise<boolean>} opts.removeOwnContainer
 * @param {() => void | Promise<void>} [opts.revokeWsToken]
 * @param {() => { owned: boolean; preservedSessionId?: { piSessionId?: string } }} opts.preserveSessionAndCheckOwner
 * @param {() => any | Promise<any>} opts.prepareAgentDir
 * @param {() => any | Promise<any>} opts.mintWsToken
 * @param {(input: { isReload: boolean; resumeSession: string | null; continueSession: boolean; agentMounts: any; wsAuth: any }) => string[]} opts.buildRunArgs
 * @param {(input: { isReload: boolean; resumeSession: string | null; continueSession: boolean; agentMounts: any; wsAuth: any; runArgs: string[] }) => string | Promise<string>} opts.launchContainer
 * @param {() => void} [opts.onNotOwned]
 * @param {() => boolean} [opts.isStopping]
 * @param {number} [opts.retryDelayMs]
 * @param {(ms: number) => Promise<void>} [opts.sleepFn]
 * @param {{ info?: (ev: string, meta?: any) => void; warn?: (ev: string, meta?: any) => void; error?: (ev: string, meta?: any) => void } | null} [opts.logger]
 * @returns {Promise<{ ok: true; cid: string; resumeSession: string | null; continueSession: boolean; runArgs: string[] } | { ok: false; reason: string; error?: string }>}
 */
export async function runPodmanReloadCycle({
  containerName,
  cname,
  project,
  fallbackSession = null,
  removeOwnContainer,
  revokeWsToken = undefined,
  preserveSessionAndCheckOwner,
  prepareAgentDir,
  mintWsToken,
  buildRunArgs,
  launchContainer,
  onNotOwned = undefined,
  isStopping = () => false,
  retryDelayMs = 1000,
  sleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  logger = null,
}) {
  let removed = Boolean(await removeOwnContainer());
  if (!removed) {
    logger?.warn?.("podman_peer_reload_remove_retry", { containerName, retryDelayMs });
    if (retryDelayMs > 0) await sleepFn(retryDelayMs);
    if (isStopping()) return { ok: false, reason: "stopping" };
    removed = Boolean(await removeOwnContainer());
  }
  if (!removed) {
    await revokeWsToken?.();
    logger?.error?.("podman_peer_reload_remove_failed", { containerName });
    return { ok: false, reason: "container_remove_failed" };
  }

  await revokeWsToken?.();
  if (isStopping()) return { ok: false, reason: "stopping" };

  const { owned, preservedSessionId } = await preserveSessionAndCheckOwner();
  if (!owned) {
    onNotOwned?.();
    return { ok: false, reason: "not_owner" };
  }

  const nextSession = preservedSessionId?.piSessionId || fallbackSession || null;
  const continueSession = !nextSession;

  const agentMounts = await prepareAgentDir();
  if (isStopping()) return { ok: false, reason: "stopping" };

  const wsAuth = await mintWsToken();
  if (isStopping()) {
    await revokeWsToken?.();
    return { ok: false, reason: "stopping" };
  }

  const runArgs = buildRunArgs({
    isReload: true,
    resumeSession: nextSession,
    continueSession,
    agentMounts,
    wsAuth,
  });

  logger?.info?.("podman_peer_reloading", {
    cname,
    project,
    containerName,
    resumeSession: nextSession,
    continueSession,
  });

  const launchInput = {
    isReload: true,
    resumeSession: nextSession,
    continueSession,
    agentMounts,
    wsAuth,
    runArgs,
  };

  let cid = "";
  let lastLaunchError = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      cid = await launchContainer(launchInput);
      if (!cid) {
        if (isStopping()) {
          await revokeWsToken?.();
          return { ok: false, reason: "stopping" };
        }
        throw new Error("podman run returned an empty container ID");
      }
      lastLaunchError = null;
      break;
    } catch (err) {
      lastLaunchError = err;
      const msg = err?.stderr ? String(err.stderr).trim() : (err?.message ?? String(err));
      if (attempt < 2) {
        if (isStopping()) {
          await revokeWsToken?.();
          return { ok: false, reason: "stopping" };
        }
        logger?.warn?.("podman_peer_reload_launch_retry", {
          containerName,
          retryDelayMs,
          error: msg,
        });
        if (retryDelayMs > 0) await sleepFn(retryDelayMs);
        if (isStopping()) {
          await revokeWsToken?.();
          return { ok: false, reason: "stopping" };
        }
      }
    }
  }

  if (lastLaunchError) {
    await revokeWsToken?.();
    const msg = lastLaunchError?.stderr
      ? String(lastLaunchError.stderr).trim()
      : (lastLaunchError?.message ?? String(lastLaunchError));
    logger?.error?.("podman_peer_reload_launch_failed", { containerName, error: msg });
    return { ok: false, reason: "container_launch_failed", error: msg };
  }

  return {
    ok: true,
    cid,
    resumeSession: nextSession,
    continueSession,
    runArgs,
  };
}

/** So many 5 s checks may find the process of a container gone before a silent `podman wait` is given up. */
const WAIT_ANSWER_POLLS = 6;

/**
 * Whether a peer whose process is gone has ended. `podman wait` answers only after the cleanup of the container,
 * and only it knows the exit code of a reload.
 */
export function isPeerGone(waiter, deadPolls) {
  const waiting = waiter?.pid && waiter.exitCode === null && waiter.signalCode === null;
  return !waiting || deadPolls > WAIT_ANSWER_POLLS;
}

/**
 * True for the session that this peer made itself. Pi saves it with the first answer, so `--session` fails for
 * a peer that has none yet. `--session-id` opens it, or starts one with the same ID.
 */
export function isOwnSession({ isReload, resumeSession, givenSession }) {
  return isReload && resumeSession !== givenSession;
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(import.meta.url);
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(selfPath);
  } catch {
    return path.resolve(process.argv[1]) === selfPath;
  }
}

function runSupervisorCli() {
// Provenance, read before the env is scrubbed below: a supervisor started from an agent's bash
// tool inherits the parent session id, a human's own shell does not.
const spawnerSessionId = (process.env.__PI_CONFIG_SESSION_ID || process.env.__PI_PARENT_SESSION_ID || "").trim() || null;
const parentSessionId = (process.env.PI_COMS_PARENT_SESSION_ID || "").trim() || null;
const createdBy = spawnerSessionId ? "agent" : "user";

const [cname, ...rest] = process.argv.slice(2);
if (!cname) {
  process.stderr.write("usage: coms-peer-supervisor.mjs <cname> [--project p] [--cwd d] [--purpose text] [--session id] [--provider p] [--model m] [--agent-dir dir] [--sandbox off|podman] [--image tag] [--cpus n] [--memory str] [--pids-limit n]\n");
  process.exit(2);
}
const SUPERVISOR_VALUE_FLAGS = new Set([
  "--project",
  "--cwd",
  "--purpose",
  "--session",
  "--provider",
  "--model",
  "--agent-dir",
  "--sandbox",
  "--image",
  "--cpus",
  "--memory",
  "--pids-limit",
  "--hub-lease-ms",
]);
// Parse argv sequentially so option values (e.g. `--purpose --model`) are never mistaken for flags (#1770).
const parsedFlags = new Map();
for (let i = 0; i < rest.length; i++) {
  const token = rest[i];
  if (SUPERVISOR_VALUE_FLAGS.has(token)) {
    const hasValue = i + 1 < rest.length;
    parsedFlags.set(token, hasValue ? rest[i + 1] : "");
    if (hasValue) i++;
  }
}
const flag = (name, fallback = undefined) => {
  const key = `--${name}`;
  if (!parsedFlags.has(key)) return fallback;
  const val = parsedFlags.get(key);
  return val ? val : fallback;
};
const project = flag("project", "default");
const cwd = flag("cwd", process.cwd());
const purpose = flag("purpose", "");
const session = flag("session", "");
const hasProviderFlag = parsedFlags.has("--provider");
const hasModelFlag = parsedFlags.has("--model");
const rawProvider = parsedFlags.get("--provider") ?? "";
const rawModel = parsedFlags.get("--model") ?? "";
if (hasProviderFlag && !isValidPeerModelToken(rawProvider)) {
  process.stderr.write("coms-peer-supervisor: invalid --provider value\n");
  process.exit(2);
}
if (hasModelFlag && !isValidPeerModelToken(rawModel)) {
  process.stderr.write("coms-peer-supervisor: invalid --model value\n");
  process.exit(2);
}
const peerProvider = rawProvider || "";
const peerModel = rawModel || "";
if (Boolean(peerProvider) !== Boolean(peerModel)) {
  process.stderr.write("coms-peer-supervisor: --provider and --model must be specified together\n");
  process.exit(2);
}
const sandbox = flag("sandbox", "off");
const imageTag = flag("image", "");
const rawHubLeaseMs = flag("hub-lease-ms", process.env.PI_WS_HUB_LEASE_MS || "");
const parsedHubLeaseMs = rawHubLeaseMs ? Number(rawHubLeaseMs) : 0;
const hubLeaseMs =
  Number.isFinite(parsedHubLeaseMs) && parsedHubLeaseMs >= MIN_HUB_LEASE_MS
    ? Math.floor(parsedHubLeaseMs)
    : 0;
const remoteHubWatchUrl = (process.env.PI_WS_REMOTE_URL || process.env.PI_WS_URL || "").trim();
const resourceArgv = [];
for (const rFlag of ["--cpus", "--memory", "--pids-limit"]) {
  if (parsedFlags.has(rFlag)) resourceArgv.push(rFlag, parsedFlags.get(rFlag));
}
const normalizedResources = parseSupervisorPodmanFlags(resourceArgv);
const { cpus, memory, pidsLimit } = normalizedResources;
const podmanResources = { cpus, memory, pidsLimit };
const rawCliAgentDir = extractAgentDirFromArgv(rest, { valueFlags: SUPERVISOR_VALUE_FLAGS });
const cliAgentDir = rawCliAgentDir ? normalizeAgentDir(rawCliAgentDir) : undefined;

const comsBase = process.env.PI_COMS_DIR && process.env.PI_COMS_DIR.trim()
  ? process.env.PI_COMS_DIR.trim()
  : path.join(os.homedir(), ".pi", "coms");
const logDir = path.join(os.homedir(), ".pi", "logs", "coms-peers");
fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
const peerLog = path.join(logDir, `${cname}@${project}.log`);

const LEVEL_ORDER = { off: -1, debug: 0, info: 1, warn: 2, error: 3 };
const minLogLevel = LEVEL_ORDER[(process.env.PI_LOG_COMS || process.env.PI_LOG_LEVEL || "info").toLowerCase()] ?? LEVEL_ORDER.info;
const log = createLoggerCore("coms-peer-supervisor", `supervisor:${cname}`, {
  isLevelEnabled: (level) => minLogLevel >= 0 && (LEVEL_ORDER[level] ?? 1) >= minLogLevel,
  write: (line) => {
    try { fs.appendFileSync(peerLog, line, { mode: 0o600 }); } catch { /* logging must never break the supervisor */ }
    if (process.stdout.isTTY) process.stdout.write(line);
  },
});

/** How long a peer gets to finish its own shutdown before SIGKILL / forced container removal. */
const STOP_TIMEOUT_DEFAULT_MS = 5000;
/** `podman rm` must not be cut off: a killed one leaves a container that stays in "Removing". On a busy disk it takes over 10 s. */
const REMOVE_TIMEOUT_MS = 60_000;
/** What a further attempt gets when Podman already used up that time. */
const REMOVE_RETRY_MS = 5000;
const STOP_TIMEOUT_MS = (() => {
  const raw = Number(process.env.PI_COMS_STOP_TIMEOUT_MS ?? STOP_TIMEOUT_DEFAULT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : STOP_TIMEOUT_DEFAULT_MS;
})();

/** Per-launch instance identity sent to `pi-ws-server` (`instance_id`) so an old supervisor never stops or erases a replacement peer.
 *  Honors `PI_COMS_SPAWN_INSTANCE_ID` when provided by `coms_peer_spawn` so the spawning session can match its exact child on join (#1680). */
const requestedSpawnInstanceId = (process.env.PI_COMS_SPAWN_INSTANCE_ID || "").trim();
const instanceId = /^[A-Za-z0-9._-]{8,128}$/.test(requestedSpawnInstanceId)
  ? requestedSpawnInstanceId
  : crypto.randomUUID();
/** Per-launch capability secret held ONLY in supervisor memory and the child's env (`PI_COMS_SHUTDOWN_TOKEN`) — never persisted to disk. */
const shutdownToken = crypto.randomBytes(32).toString("hex");

/** Bounded grace window for Pi 1.7.0 in-process RPC `ctx.shutdown()` before escalating to SIGTERM / podman stop (#1488). */
function computeGraceTimeoutMs(totalMs) {
  return Math.max(100, Math.min(3000, Math.floor(totalMs * 0.6)));
}

/** Set once: later records (stop/exit) must not rewrite the peer's real start time. */
const startedAt = new Date().toISOString();
const supervisorSlotToken = `sup-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
let supervisorSlotReserved = false;
let supervisorSlotCancelled = false;
let supervisorSlotPromise = null;
let supervisorSlotRenewTimer = null;
let cachedWsHubTarget = null;

async function getLocalWsHubTarget(forceRefresh = false) {
  if (!forceRefresh && cachedWsHubTarget) return cachedWsHubTarget;
  const target = await resolveHostPiWsTarget({ homeDir: os.homedir(), env: process.env, timeoutMs: 800 });
  cachedWsHubTarget = target || null;
  return cachedWsHubTarget;
}

function stopStartupSlotRenewTimer() {
  if (supervisorSlotRenewTimer) {
    clearInterval(supervisorSlotRenewTimer);
    supervisorSlotRenewTimer = null;
  }
}

async function writeSupervisorStartupSlot() {
  if (supervisorSlotCancelled || stateRecordWritten) return;
  const run = (async () => {
    try {
      const target = await getLocalWsHubTarget();
      if (!target || supervisorSlotCancelled || stateRecordWritten) return;
      const slot = await reserveHostPiWsSpawnSlot(target, {
        name: cname,
        project,
        ownerPid: process.pid,
        token: supervisorSlotToken,
      });
      if (!slot) return;
      if (supervisorSlotCancelled || stateRecordWritten) {
        // State record was already published or supervisor began exiting while reserve was in flight.
        await releaseHostPiWsSpawnSlot(target, { token: supervisorSlotToken }).catch(() => {});
        return;
      }
      supervisorSlotReserved = true;
      if (!supervisorSlotRenewTimer) {
        supervisorSlotRenewTimer = setInterval(() => {
          if (supervisorSlotCancelled || stateRecordWritten || !supervisorSlotReserved) {
            stopStartupSlotRenewTimer();
            return;
          }
          void getLocalWsHubTarget()
            .then((t) =>
              t
                ? reserveHostPiWsSpawnSlot(t, {
                    name: cname,
                    project,
                    ownerPid: process.pid,
                    token: supervisorSlotToken,
                  })
                : null,
            )
            .catch(() => {});
        }, 60_000);
        supervisorSlotRenewTimer.unref?.();
      }
    } catch (error) {
      log.debug("startup_slot_reserve_failed", { cname, project, error: error?.message ?? String(error) });
    }
  })();
  supervisorSlotPromise = run;
  await run;
  if (supervisorSlotPromise === run) supervisorSlotPromise = null;
}

async function clearSupervisorStartupSlot() {
  supervisorSlotCancelled = true;
  stopStartupSlotRenewTimer();
  if (supervisorSlotPromise) {
    try { await supervisorSlotPromise; } catch { /* ignore */ }
  }
  if (!supervisorSlotReserved) return;
  supervisorSlotReserved = false;
  try {
    const target = await getLocalWsHubTarget();
    if (!target) return;
    await releaseHostPiWsSpawnSlot(target, { token: supervisorSlotToken });
  } catch { /* best-effort; hub also prunes dead ownerPid + TTL */ }
}

let stateRecordWritten = false;
let terminalStateQueued = false;
let stateWriteChain = Promise.resolve();

function writeStateRecord(baseFields, extra = {}) {
  const isTerminal = Boolean(extra && (extra.exitedAt || extra.failedAt));
  if (isTerminal) {
    terminalStateQueued = true;
  } else if (terminalStateQueued) {
    // Drop late non-terminal startup writes once a terminal exit/failure write has been queued.
    return stateWriteChain.then(() => null);
  }
  const state = {
    cname,
    instanceId,
    createdBy,
    createdBySession: spawnerSessionId,
    ...(spawnerSessionId ? { parentPiSessionId: spawnerSessionId } : {}),
    ...(parentSessionId ? { parentSessionId } : {}),
    pid: process.pid,
    project,
    purpose,
    ...(peerProvider ? { provider: peerProvider } : {}),
    ...(peerModel ? { model: peerModel } : {}),
    ...(session ? { session } : {}),
    startedAt,
    ...baseFields,
    ...extra,
  };
  const run = async () => {
    if (!isTerminal && terminalStateQueued) return null;
    let lastTarget = null;
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const target = await getLocalWsHubTarget(attempt > 0);
        lastTarget = target;
        if (target) {
          const res = await upsertHostPiWsSupervisionRecord(target, {
            record: state,
            checkOwnerPid: process.pid,
            stateRecordWritten,
            preserveSession: true,
          });
          if (res?.ok) {
            if (res.owned !== false) {
              stateRecordWritten = true;
              await clearSupervisorStartupSlot();
            } else {
              log.info("state_upsert_skipped_not_owner", { cname, project });
            }
            return state;
          }
        }
      } catch (error) {
        lastError = error?.message ?? String(error);
      }
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 150));
      }
    }
    log.warn("state_upsert_unavailable", {
      cname,
      project,
      hasTarget: Boolean(lastTarget),
      ...(lastError ? { error: lastError } : {}),
    });
    return state;
  };
  const next = stateWriteChain.then(run, run);
  stateWriteChain = next.then(() => {}, () => {});
  return next;
}

async function preserveSessionAndCheckOwner() {
  let owner = null;
  try {
    const target = await getLocalWsHubTarget();
    if (target) {
      owner = await fetchHostPiWsSupervisionRecord(target, cname, project);
    }
  } catch { /* hub unreachable or no record yet */ }
  if (owner && owner.pid && owner.pid !== process.pid) {
    // A revived peer starts while its predecessor's stopped/failed record is still in hub state.
    // Before this supervisor publishes its own record, supersede a retired predecessor rather
    // than misclassifying it as a replacement supervisor.
    const isRetiredPredecessor =
      !stateRecordWritten
      && Boolean(owner.exitedAt || owner.failedAt)
      && (typeof owner.startedAt !== "string" || !owner.startedAt || owner.startedAt < startedAt);
    if (isRetiredPredecessor) {
      return { owned: true, preservedSessionId: {} };
    }
    log.info("record_owned_by_replacement", { cname, project, ownerPid: owner.pid });
    return { owned: false, preservedSessionId: {} };
  }
  const preservedSessionId = owner && typeof owner.piSessionId === "string" && owner.piSessionId
    ? { piSessionId: owner.piSessionId }
    : {};
  return { owned: true, preservedSessionId };
}

function scrubPeerEnv() {
  const env = { ...process.env };
  // The parent's identity must not leak into the peer, or coms adopts its session id and the
  // endpoint collides with a live peer.
  delete env.__PI_CONFIG_SESSION_ID;
  delete env.__PI_PARENT_SESSION_ID;
  delete env.PI_SUBAGENT_CHILD;
  delete env.PI_SUBAGENT_NAME;
  delete env.PI_COMS_SPAWN_INSTANCE_ID;
  // Never leak the spawning parent's model or peer identity/purpose env vars into the peer (#1770).
  delete env.PI_MODEL;
  delete env.PI_PROVIDER;
  delete env.PI_PRIMARY_MODEL;
  delete env.PI_PEER_PURPOSE;
  delete env.PI_PEER_CNAME;
  delete env.PI_PEER_PROJECT;
  delete env.PI_PEER_RELOADED;
  // Mark only the spawned child process as a supervised headless COMS peer so interactive-only
  // tools like ask_user stay disabled on the peer without touching the spawner's environment.
  env.PI_COMS_SUPERVISED_PEER = "1";
  env.PI_COMS_INSTANCE_ID = instanceId;
  env.PI_COMS_SHUTDOWN_TOKEN = shutdownToken;
  if (parentSessionId) {
    env.PI_COMS_PARENT_SESSION_ID = parentSessionId;
  } else {
    delete env.PI_COMS_PARENT_SESSION_ID;
  }
  return env;
}

// ── Rootless Podman sandbox mode ──────────────────────────────────────

function resolveHostAgentDir() {
  if (cliAgentDir) return cliAgentDir;
  const fromEnv = (process.env.PI_CODING_AGENT_DIR || "").trim();
  if (fromEnv) return normalizeAgentDir(fromEnv);
  return path.join(os.homedir(), ".pi", "agent");
}

async function startPodmanPeer() {
  if (!imageTag) {
    log.error("podman_missing_image_arg", { cname, project });
    process.exit(1);
  }
  if (normalizedResources.fallbacks.length > 0) {
    log.warn("podman_resource_fallback_applied", {
      cname,
      project,
      fallbacks: normalizedResources.fallbacks,
      effective: podmanResources,
    });
  }
  const containerName = buildPeerContainerName(project, cname);
  if (!isValidPeerContainerName(containerName)) {
    log.error("podman_invalid_container_name", { containerName, cname, project });
    process.exit(1);
  }
  const pkgRoot = resolvePackageRoot(import.meta.url);
  const entrypointPath = path.join(pkgRoot, "scripts", "podman-peer-entrypoint.sh");
  const hostAgentDir = resolveHostAgentDir();
  // Keep per-container sandboxes outside comsBase (`~/.pi/sandboxes/<container>`) so peers
  // cannot access other peers' workspaces or host supervision records in `~/.pi/coms/peers/`.
  const sandboxBaseDir = resolveSandboxBaseDir();
  const sandboxDir = path.join(sandboxBaseDir, containerName);
  const sandboxExistedBeforeStart = fs.existsSync(sandboxDir);
  const removeOwnSandboxDir = () =>
    removeValidatedSandboxDir(sandboxDir, containerName, {
      sandboxBaseDir,
      expectedOwnerInstanceId: instanceId,
      logger: log,
    });
  let cleanupOnUnhandledStartFailure = () => {
    if (!sandboxExistedBeforeStart) {
      removeOwnSandboxDir();
    }
  };
  fs.mkdirSync(sandboxDir, { recursive: true, mode: 0o700 });
  // Podman does not start a container when a mounted folder is missing.
  fs.mkdirSync(path.join(comsBase, "projects", project), { recursive: true, mode: 0o700 });
  if (!sandboxExistedBeforeStart) {
    writeSandboxOwnerMarker(sandboxDir, instanceId);
  }

  // Reserve a provisional startup slot on `pi-ws-server` BEFORE slow workspace cloning/staging
  // so cross-process `coms_max_concurrent_peers` checks immediately count this supervisor (#1934).
  await writeSupervisorStartupSlot();

  const hostGlobalGitignorePath = resolveHostGlobalGitignore({ logger: log });
  const mountableGlobalGitignorePath = stageHostGlobalGitignoreForPodman(
    sandboxDir,
    hostGlobalGitignorePath,
    { logger: log },
  );
  const hostQodoDir = resolveHostQodoDir(os.homedir(), { logger: log });
  const hostQodoLauncher = hostQodoDir ? resolveHostQodoLauncher(hostQodoDir) : null;

  let workspacePath;
  let workspaceSourceCwd = cwd;
  try {
    const ws = prepareSandboxWorkspace({
      sandboxDir,
      sourceCwd: cwd,
      project,
      cname,
      containerName,
      parentPiSessionId: spawnerSessionId || undefined,
      hostAgentDir,
      hostGlobalGitignorePath,
      logger: log,
    });
    workspacePath = ws.workspaceDir;
    if (typeof ws.sourceCwd === "string" && ws.sourceCwd.trim()) {
      workspaceSourceCwd = ws.sourceCwd;
    }
  } catch (err) {
    const msg = err?.message ?? String(err);
    log.error("sandbox_workspace_prepare_failed", { containerName, cwd, error: msg });
    if (!sandboxExistedBeforeStart) {
      removeOwnSandboxDir();
    }
    await writeStateRecord(
      { childPid: null, cwd, container: containerName, image: imageTag, sandbox: "podman", resources: podmanResources },
      { failedAt: new Date().toISOString(), failure: msg },
    );
    await clearSupervisorStartupSlot();
    process.exit(1);
  }

  const gitconfigSeedPath = writeGitconfigSeed(sandboxDir, cwd, {
    hostGlobalGitignorePath: mountableGlobalGitignorePath,
  });
  const hostGlobalMemoryDir = resolveHostGlobalMemoryDir(os.homedir(), {
    createIfMissing: true,
    logger: log,
  });
  const hostGlobalDataDir = resolveHostGlobalDataDir(os.homedir(), {
    createIfMissing: true,
    logger: log,
  });
  let hostProjectMemoryDir = resolveHostProjectMemoryDir(workspaceSourceCwd, {
    workspaceDir: workspacePath,
    homeDir: os.homedir(),
    createIfMissing: true,
    logger: log,
  });
  if (hostProjectMemoryDir && !prepareWorkspaceProjectMemoryMountpoint(workspacePath)) {
    hostProjectMemoryDir = null;
  }
  let hostProjectDataDir = resolveHostProjectDataDir(workspaceSourceCwd, {
    workspaceDir: workspacePath,
    homeDir: os.homedir(),
    createIfMissing: true,
    logger: log,
  });
  if (hostProjectDataDir && !prepareWorkspaceProjectDataMountpoint(workspacePath)) {
    hostProjectDataDir = null;
  }

  // Claim sandbox directory ownership BEFORE removing any previous container so the
  // exiting supervisor sees our marker and never wipes our active sandbox (#2004).
  writeSandboxOwnerMarker(sandboxDir, instanceId);
  // Stop any previous container with the same verified identity-hashed container name
  // ONLY AFTER workspace preparation succeeds so a failed launch (e.g. non-Git cwd or
  // failed clone) never kills an already-running peer.
  try {
    execFileSync("podman", ["rm", "-f", "--", containerName], { stdio: "ignore", timeout: REMOVE_TIMEOUT_MS });
  } catch { /* not running */ }
  cleanupOnUnhandledStartFailure = () => {
    removeOwnSandboxDir();
  };

  const containerEnv = scrubPeerEnv();
  // Resolve GitHub token via host `gh auth token` if not already in env (never logged, never in argv)
  if (!containerEnv.GITHUB_TOKEN && !containerEnv.GH_TOKEN) {
    try {
      const token = execFileSync("gh", ["auth", "token", "--hostname", process.env.GH_HOST || "github.com"], { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] }).trim();
      if (token) containerEnv.GITHUB_TOKEN = token;
    } catch { /* gh not authenticated or unavailable */ }
  }

  const pidashTarget = resolveHostPidashTarget(workspaceSourceCwd, {
    homeDir: os.homedir(),
    env: process.env,
    logger: log,
  });
  const pidashPort = pidashTarget.port;

  // Connect Podman peer directly to host pi-ws-server over host.containers.internal + minted bearer token (#1891).
  const wsTokenLifecycle = createWsHubTokenLifecycle({
    resolveTarget: () => resolveHostPiWsTarget({ homeDir: os.homedir(), env: process.env }),
    validateBind: validatePodmanWsHubBind,
    onInvalidBind: (target, bindCheck) => {
      log.error("podman_ws_hub_loopback_bind", {
        containerName,
        bind: target.bind,
        port: target.port,
        error: bindCheck.error,
      });
      process.stderr.write(`coms-peer-supervisor: ${bindCheck.error}\n`);
      void writeStateRecord(
        { childPid: null, cwd: workspacePath, sourceCwd: workspaceSourceCwd, container: containerName, image: imageTag, sandbox: "podman", resources: podmanResources },
        { failedAt: new Date().toISOString(), failure: bindCheck.error },
      ).finally(() => clearSupervisorStartupSlot().finally(() => {
        if (removeOwnContainer()) {
          removeOwnSandboxDir();
        }
        process.exit(1);
      }));
    },
    mintToken: (target) =>
      mintHostPiWsPeerToken(target, {
        label: `podman:${cname}@${project}`,
        machine: containerName,
      }),
    revokeToken: revokeHostPiWsPeerToken,
    isShuttingDown: () => stopping || exited,
    onTokenMinted: (target, minted) => {
      containerEnv.PI_WS_TOKEN = minted.token;
      if (target.remote) containerEnv.PI_WS_REMOTE_TOKEN = minted.token;
    },
    onTokenCleared: () => {
      delete containerEnv.PI_WS_TOKEN;
      delete containerEnv.PI_WS_REMOTE_TOKEN;
    },
    logger: log,
    containerName,
  });
  const ensureWsHubToken = () => wsTokenLifecycle.ensureToken();
  const revokeWsTokenIfNeeded = (timeoutMs = 2_000) => wsTokenLifecycle.revokeIfNeeded(timeoutMs);
  // Retain the exact container ID returned by THIS supervisor's `podman run` so stop/wait/rm
  // can NEVER affect a replacement container that later reuses `containerName`.
  let containerId = "";
  let hostPid = null;
  let reloadCount = 0;
  let lastReloadedAt = null;
  let reloading = false;
  const getBaseFields = () => ({
    childPid: hostPid,
    cwd: workspacePath,
    sourceCwd: workspaceSourceCwd,
    container: containerName,
    containerId,
    image: imageTag,
    sandbox: "podman",
    resources: podmanResources,
    ...(reloadCount > 0 ? { reloadCount, reloadedAt: lastReloadedAt } : {}),
  });

  let stopping = false;
  let podmanStopStarted = false;
  let stopSignal = null;
  let stoppedAt = null;
  let shutdownMode = null;
  let capturedSessionId = null;
  let forced = false;
  let graceTimer = null;
  let forceTimer = null;
  let pollTimer = null;
  let waiter = null;
  let inspectProc = null;
  let inspectDelayTimer = null;
  let inspectDelayResolve = null;
  let exited = false;
  let containerRemoved = false;
  let cleanupError = null;
  let podmanLeaseWatchdog = null;

  const stopWaiter = () => {
    if (waiter && waiter.exitCode === null && waiter.signalCode === null) {
      try { waiter.kill("SIGTERM"); } catch { /* already gone */ }
    }
  };

  const abortHostPidInspect = () => {
    if (inspectProc && inspectProc.exitCode === null && inspectProc.signalCode === null) {
      try { inspectProc.kill("SIGTERM"); } catch { /* already gone */ }
    }
    inspectProc = null;
    if (inspectDelayTimer) {
      clearTimeout(inspectDelayTimer);
      inspectDelayTimer = null;
    }
    if (inspectDelayResolve) {
      const resolve = inspectDelayResolve;
      inspectDelayResolve = null;
      resolve();
    }
  };

  /** Not `podman inspect`: that already fails for a container whose removal was cut off, which still needs a second `rm`. */
  const isContainerGone = () => {
    if (!containerId) return true;
    try {
      execFileSync("podman", ["container", "exists", containerId], { stdio: "ignore", timeout: 5000 });
      return false;
    } catch (err) {
      return err?.status === 1;
    }
  };

  /** All attempts for one container share the time, so a hanging Podman cannot hold up the exit for minutes. */
  let removeDeadline = null;
  const removeOwnContainer = () => {
    if (containerRemoved || !containerId) return true;
    let lastError = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        removeDeadline ??= Date.now() + REMOVE_TIMEOUT_MS;
        const timeout = Math.max(REMOVE_RETRY_MS, removeDeadline - Date.now());
        execFileSync("podman", ["rm", "-f", "--", containerId], { stdio: "ignore", timeout });
        containerRemoved = true;
        cleanupError = null;
        log.debug("podman_container_removed", { containerName, cid: containerId.slice(0, 12), attempt });
        return true;
      } catch (err) {
        lastError = err?.message ?? String(err);
        if (isContainerGone()) {
          containerRemoved = true;
          cleanupError = null;
          log.debug("podman_container_already_gone", { containerName, cid: containerId.slice(0, 12), attempt });
          return true;
        }
        log.warn("podman_container_remove_failed", {
          containerName,
          cid: containerId.slice(0, 12),
          attempt,
          error: lastError,
        });
        if (attempt < 2) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
        }
      }
    }
    cleanupError = lastError || "podman rm -f failed";
    log.error("podman_container_cleanup_exhausted", {
      containerName,
      cid: containerId.slice(0, 12),
      error: cleanupError,
    });
    return false;
  };

  const finalize = async (code, signal) => {
    if (exited) return;
    exited = true;
    podmanLeaseWatchdog?.stop();
    abortHostPidInspect();
    stopWaiter();
    if (pollTimer) clearInterval(pollTimer);
    if (graceTimer) clearTimeout(graceTimer);
    if (forceTimer) clearTimeout(forceTimer);
    // Always remove THIS supervisor's exited container (by immutable containerId) so stopped
    // containers never accumulate or block `pruneStalePeerImages`.
    const containerGone = removeOwnContainer();
    await revokeWsTokenIfNeeded();
    log.info("podman_peer_exited", { containerName, cid: containerId.slice(0, 12), code, signal, forced, shutdownMode, containerRemoved });
    const { owned, preservedSessionId } = await preserveSessionAndCheckOwner();
    if (!owned) {
      await clearSupervisorStartupSlot();
      process.exit(0);
    }
    // Remove this peer's sandbox directory strictly AFTER confirming container removal AND
    // verifying both hub ownership and the `.peer-owner` instance marker so neither a still-
    // running container nor a replacement supervisor's active sandbox is ever deleted.
    if (containerGone) {
      removeOwnSandboxDir();
    } else {
      log.warn("podman_sandbox_cleanup_skipped_container_still_present", {
        containerName,
        cid: containerId.slice(0, 12),
        cleanupError,
      });
    }
    const sessionField = preservedSessionId.piSessionId
      ? preservedSessionId
      : (capturedSessionId ? { piSessionId: capturedSessionId } : {});
    await writeStateRecord(getBaseFields(), {
      ...sessionField,
      ...(stopping ? { stoppedAt, stopSignal } : {}),
      ...(shutdownMode ? { shutdownMode } : {}),
      exitedAt: new Date().toISOString(),
      exitCode: code,
      exitSignal: signal,
      ...(forced ? { forced: true } : {}),
      ...(cleanupError ? { cleanupError } : {}),
    });
    await clearSupervisorStartupSlot();
    process.exit(0);
  };

  const escalateToPodmanStop = (signal) => {
    if (exited || podmanStopStarted) return;
    podmanStopStarted = true;
    if (!containerId) {
      finalize(0, signal);
      return;
    }
    const stopSeconds = Math.max(1, Math.ceil(STOP_TIMEOUT_MS / 1000));
    log.info("podman_peer_stopping_graceful", { containerName, cid: containerId.slice(0, 12), signal, stopSeconds });

    // Orderly stop targeting immutable containerId (never reusable containerName).
    const stopper = spawn("podman", ["stop", "-t", String(stopSeconds), "--", containerId], {
      stdio: "ignore",
    });
    stopper.on("exit", () => {
      removeOwnContainer();
      finalize(0, signal);
    });
    stopper.on("error", () => {
      forced = true;
      removeOwnContainer();
      finalize(0, signal);
    });

    forceTimer = setTimeout(() => {
      forced = true;
      log.warn("podman_peer_stop_escalated", { containerName, cid: containerId.slice(0, 12), timeoutMs: STOP_TIMEOUT_MS });
      removeOwnContainer();
      finalize(0, signal);
    }, STOP_TIMEOUT_MS + 3000);
  };

  const stopContainer = (signal) => {
    if (stopping) return;
    stopping = true;
    podmanLeaseWatchdog?.stop();
    stopSignal = signal;
    stoppedAt = new Date().toISOString();
    const stopStartedAt = Date.now();
    abortHostPidInspect();
    void (async () => {
      const { owned } = await preserveSessionAndCheckOwner();
      if (!owned) {
        exited = true;
        stopWaiter();
        log.info("podman_stop_skipped_not_owner", { containerName, cid: containerId.slice(0, 12), signal });
        // Still clean up ONLY our own containerId (never touching the replacement) and revoke our bearer token.
        removeOwnContainer();
        await clearSupervisorStartupSlot();
        await revokeWsTokenIfNeeded();
        process.exit(0);
        return;
      }

      const graceMs = computeGraceTimeoutMs(STOP_TIMEOUT_MS);
      const ackTimeoutMs = Math.min(1000, Math.max(100, Math.floor(graceMs / 2)));

      if (wsTokenLifecycle.getState().wsHubTarget && containerId) {
        let res = null;
        const currentWsHubTarget = wsTokenLifecycle.getState().wsHubTarget;
        if (currentWsHubTarget) {
          res = await requestHostPiWsPeerShutdown(currentWsHubTarget, {
            instanceId,
            name: cname,
            project,
            timeoutMs: ackTimeoutMs,
            senderSession: `supervisor:${process.pid}`,
            reason: `supervisor_${signal}`,
            shutdownToken,
          });
        }
        if (exited) return;
        if (res?.ok) {
          shutdownMode = "rpc-graceful";
          log.info("podman_peer_graceful_shutdown_acked", {
            containerName,
            cid: containerId.slice(0, 12),
            signal,
            busy: res.busy,
            graceMs,
          });
          const remainingGraceMs = Math.max(50, graceMs - (Date.now() - stopStartedAt));
          graceTimer = setTimeout(() => {
            if (exited) return;
            shutdownMode = "signal";
            log.warn("podman_peer_graceful_shutdown_timeout", {
              containerName,
              cid: containerId.slice(0, 12),
              signal,
              timeoutMs: graceMs,
            });
            escalateToPodmanStop(signal);
          }, remainingGraceMs);
          return;
        }
        shutdownMode = "signal";
        log.debug("podman_peer_graceful_shutdown_fallback", {
          containerName,
          cid: containerId.slice(0, 12),
          reason: res?.reason ?? "ws_hub_unavailable",
        });
        escalateToPodmanStop(signal);
        return;
      }

      shutdownMode = "signal";
      escalateToPodmanStop(signal);
    })();
  };

  // Register termination handlers ONCE before launching any container so early signals,
  // crashes, or reload restarts never orphan a container (#1756).
  process.on("SIGTERM", () => stopContainer("SIGTERM"));
  process.on("SIGINT", () => stopContainer("SIGINT"));
  process.on("SIGHUP", () => stopContainer("SIGHUP"));

  const inspectHostPidOnce = () => new Promise((resolve) => {
    if (!containerId) {
      resolve(null);
      return;
    }
    try {
      const proc = execFile(
        "podman",
        ["inspect", "-f", "{{.State.Pid}}", "--", containerId],
        { encoding: "utf8", timeout: 5000 },
        (err, stdout) => {
          if (inspectProc === proc) inspectProc = null;
          if (err) {
            resolve(null);
            return;
          }
          const parsed = Number.parseInt(String(stdout).trim(), 10);
          resolve(isPidAlive(parsed) ? parsed : null);
        },
      );
      inspectProc = proc;
    } catch {
      inspectProc = null;
      resolve(null);
    }
  });

  const buildContainerRunArgs = ({ isReload, resumeSession, agentMounts, wsAuth }) => {
    // Read again for every container, because the login lives only a few days.
    const codexLogin = resolveCodexPeerLogin(workspaceSourceCwd);
    if (codexLogin) containerEnv.PI_PEER_CODEX_LOGIN = codexLogin;
    else delete containerEnv.PI_PEER_CODEX_LOGIN;
    const {
      agentDir,
      hostMounts,
    } = agentMounts;
    const tokenState = wsTokenLifecycle.getState();
    const activeTarget = wsAuth?.wsHubTarget ?? tokenState.wsHubTarget;
    const activeToken = wsAuth?.mintedWsToken ?? tokenState.mintedWsToken;
    return buildPodmanRunArgs({
      containerName,
      imageTag,
      uid: typeof process.getuid === "function" ? process.getuid() : 1000,
      gid: typeof process.getgid === "function" ? process.getgid() : 1000,
      selinuxEnforcing: isSelinuxEnforcing(),
      cpus,
      memory,
      pidsLimit,
      piConfigDir: pkgRoot,
      agentDir,
      hostMounts,
      hostGlobalMemoryDir,
      hostGlobalDataDir,
      hostProjectMemoryDir,
      hostProjectDataDir,
      entrypointPath,
      gitconfigSeedPath,
      hostGlobalGitignorePath: mountableGlobalGitignorePath,
      hostQodoDir,
      hostQodoLauncher,
      workspacePath,
      comsDir: comsBase,
      cname,
      project,
      purpose,
      ...(resumeSession ? { [isOwnSession({ isReload, resumeSession, givenSession: session }) ? "sessionId" : "session"]: resumeSession } : {}),
      ...(isReload && !resumeSession ? { continueSession: true } : {}),
      ...(isReload ? { reloaded: true } : {}),
      ...(peerProvider ? { provider: peerProvider } : {}),
      ...(peerModel ? { model: peerModel } : {}),
      parentSessionId: parentSessionId || undefined,
      pidashPort,
      ...(activeTarget && activeToken
        ? {
            wsHubPort: activeTarget.port,
            wsHubHost: activeTarget.remote ? activeTarget.probeHost : DEFAULT_PI_WS_HOST,
            wsHubSecure: activeTarget.secure === true,
            wsHubRemote: activeTarget.remote === true,
            wsHubTokenEnv: true,
          }
        : {}),
      env: containerEnv,
      codexLogin: codexLogin !== undefined,
    });
  };

  const launchPodmanContainer = async ({ isReload, resumeSession, prebuilt = null, throwOnRunFailure = false }) => {
    if (stopping || exited) return "";
    let runArgs;
    if (prebuilt?.runArgs) {
      runArgs = prebuilt.runArgs;
    } else {
      // Re-run `prepareSandboxAgentDir` on every start AND reload so Podman peers pick up
      // freshly deployed host extensions, skills, prompts, and settings without re-cloning workspace.
      const agentMounts = prepareSandboxAgentDir({
        sandboxDir,
        hostAgentDir,
        sourceCwd: workspaceSourceCwd,
        workspacePath,
        piConfigDir: pkgRoot,
        logger: log,
      });

      const wsAuth = await ensureWsHubToken();
      if (stopping || exited) {
        await revokeWsTokenIfNeeded();
        return "";
      }

      runArgs = buildContainerRunArgs({
        isReload,
        resumeSession,
        agentMounts,
        wsAuth: wsAuth ?? wsTokenLifecycle.getState(),
      });
    }

    if (stopping || exited) {
      await revokeWsTokenIfNeeded();
      return "";
    }

    let cid = "";
    try {
      cid = execFileSync("podman", runArgs, { encoding: "utf8", env: containerEnv, timeout: 60_000 }).trim();
      if (!cid) throw new Error("podman run returned an empty container ID");
    } catch (err) {
      const msg = err?.stderr ? String(err.stderr).trim() : (err?.message ?? String(err));
      log.error("podman_run_failed", { containerName, imageTag, isReload, error: msg });
      if (throwOnRunFailure) {
        throw err;
      }
      if (removeOwnContainer()) {
        removeOwnSandboxDir();
      }
      await revokeWsTokenIfNeeded();
      await writeStateRecord(
        { childPid: null, cwd: workspacePath, sourceCwd: workspaceSourceCwd, container: containerName, image: imageTag, sandbox: "podman", resources: podmanResources },
        { failedAt: new Date().toISOString(), failure: msg },
      );
      await clearSupervisorStartupSlot();
      process.exit(1);
    }

    cleanupOnUnhandledStartFailure = null;

    if (isReload) {
      reloadCount += 1;
      lastReloadedAt = new Date().toISOString();
    }
    containerId = cid;
    containerRemoved = false;
    removeDeadline = null;
    hostPid = null;
    reloading = false;

    const currentCid = cid;
    waiter = spawn("podman", ["wait", "--", currentCid], { stdio: ["ignore", "pipe", "ignore"] });
    let waitOut = "";
    waiter.stdout.on("data", (d) => { waitOut += String(d); });
    waiter.on("exit", () => {
      if (podmanStopStarted || containerId !== currentCid) return;
      const parsedCode = Number.parseInt(waitOut.trim(), 10);
      if (parsedCode === PEER_RELOAD_EXIT_CODE && !stopping && !exited) {
        reloading = true;
        abortHostPidInspect();
        if (pollTimer) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
        void runPodmanReloadCycle({
          containerName,
          cname,
          project,
          fallbackSession: session || null,
          removeOwnContainer,
          revokeWsToken: revokeWsTokenIfNeeded,
          preserveSessionAndCheckOwner,
          prepareAgentDir: () => prepareSandboxAgentDir({
            sandboxDir,
            hostAgentDir,
            sourceCwd: workspaceSourceCwd,
            workspacePath,
            piConfigDir: pkgRoot,
            logger: log,
          }),
          mintWsToken: async () => (await ensureWsHubToken()) ?? { wsHubTarget: null, mintedWsToken: null },
          buildRunArgs: ({ isReload: nextIsReload, resumeSession: nextResume, agentMounts, wsAuth }) =>
            buildContainerRunArgs({ isReload: nextIsReload, resumeSession: nextResume, agentMounts, wsAuth }),
          launchContainer: async ({ isReload: nextIsReload, resumeSession: nextResume, agentMounts, wsAuth, runArgs: nextRunArgs }) =>
            launchPodmanContainer({
              isReload: nextIsReload,
              resumeSession: nextResume,
              prebuilt: { agentMounts, wsAuth, runArgs: nextRunArgs },
              throwOnRunFailure: true,
            }),
          onNotOwned: () => process.exit(0),
          isStopping: () => stopping || exited,
          logger: log,
        }).then((cycleRes) => {
          if (!cycleRes.ok && cycleRes.reason !== "not_owner" && cycleRes.reason !== "stopping") {
            log.error("podman_peer_reload_aborted", { containerName, reason: cycleRes.reason });
            finalize(1, null);
          }
        }).catch((err) => {
          log.error("podman_peer_reload_failed", { containerName, error: err?.message ?? String(err) });
          finalize(1, null);
        });
        return;
      }
      finalize(Number.isInteger(parsedCode) ? parsedCode : null, null);
    });
    waiter.on("error", () => {
      // Fall back to hostPid poll if `podman wait` fails to spawn
    });

    // Async PID discovery yields to the event loop so signals arriving during slow/failing
    // `podman inspect` probes run `stopContainer` immediately instead of stalling up to ~100s.
    for (let attempt = 0; attempt < 20 && !stopping && !exited && !reloading && containerId === currentCid; attempt++) {
      const parsed = await inspectHostPidOnce();
      if (stopping || exited || reloading || containerId !== currentCid) return cid;
      if (parsed !== null) {
        hostPid = parsed;
        break;
      }
      await new Promise((resolve) => {
        inspectDelayResolve = resolve;
        inspectDelayTimer = setTimeout(() => {
          inspectDelayTimer = null;
          inspectDelayResolve = null;
          resolve();
        }, 100);
      });
      if (stopping || exited || reloading || containerId !== currentCid) return cid;
    }
    if (stopping || exited || reloading || containerId !== currentCid) return cid;

    if (pollTimer) clearInterval(pollTimer);
    let deadPolls = 0;
    pollTimer = setInterval(() => {
      if (stopping || reloading || !hostPid || isPidAlive(hostPid)) return;
      if (isPeerGone(waiter, ++deadPolls)) finalize(null, null);
    }, 5000);
    pollTimer.unref?.();

    await writeStateRecord(getBaseFields());
    log.info(isReload ? "podman_peer_reloaded" : "podman_peer_started", {
      cname,
      project,
      containerName,
      cid: containerId.slice(0, 12),
      hostPid,
      imageTag,
      reloadCount,
      provider: peerProvider || null,
      model: peerModel || null,
      resources: podmanResources,
      workspacePath,
      pidashPort,
      hostGlobalGitignore: Boolean(mountableGlobalGitignorePath),
      hostQodo: Boolean(hostQodoDir),
    });
    return cid;
  };

  if (hubLeaseMs > 0 && remoteHubWatchUrl) {
    podmanLeaseWatchdog = createHubLeaseWatchdog({
      leaseMs: hubLeaseMs,
      probeHub: () => probeHubHealthUrl(remoteHubWatchUrl),
      onLeaseExpired: () => stopContainer("LEASE_EXPIRED"),
      logger: log,
    });
    podmanLeaseWatchdog.start();
    log.info("podman_peer_hub_lease_watchdog_armed", { cname, containerName, hubLeaseMs });
  }

  try {
    await launchPodmanContainer({ isReload: false, resumeSession: session || null });
  } catch (err) {
    cleanupOnUnhandledStartFailure?.();
    throw err;
  }
}

// ── Native host process mode (default) ────────────────────────────────

function startNativePeer() {
  const env = scrubPeerEnv();
  if (cliAgentDir) {
    env.PI_CODING_AGENT_DIR = cliAgentDir;
    log.info(`peer ${cname} using agent dir ${cliAgentDir}`);
  }
  // Pass peer purpose via PI_PEER_PURPOSE env scoped to PI_PEER_CNAME/PI_PEER_PROJECT
  // (unified with Podman peers) rather than `pi --purpose <val>` CLI argv so leading-dash
  // values like "--model" never trip upstream Pi's flag parser.
  env.PI_PEER_CNAME = cname;
  env.PI_PEER_PROJECT = project;
  if (purpose) env.PI_PEER_PURPOSE = purpose;

  const buildNativeArgs = ({ isReload, resumeSession }) => {
    const nextArgs = ["--mode", "rpc", "--coms", "--cname", cname, "--project", project];
    if (resumeSession) nextArgs.push(isOwnSession({ isReload, resumeSession, givenSession: session }) ? "--session-id" : "--session", resumeSession);
    else if (isReload) nextArgs.push("--continue");
    if (peerProvider) nextArgs.push("--provider", peerProvider);
    if (peerModel) nextArgs.push("--model", peerModel);
    return nextArgs;
  };

  // Provisional startup slot on `pi-ws-server` before child spawn completes so cross-process cap checks count it immediately.
  void writeSupervisorStartupSlot();

  let child = null;
  let stopping = false;
  let stopSignal = null;
  let stoppedAt = null;
  let shutdownMode = null;
  let capturedSessionId = null;
  let forced = false;
  let childExited = false;
  let graceTimer = null;
  let stopTimer = null;
  let leaseWatchdog = null;
  let reloadCount = 0;
  let lastReloadedAt = null;

  const baseFields = () => ({
    childPid: child?.pid ?? null,
    cwd,
    ...(reloadCount > 0 ? { reloadCount, reloadedAt: lastReloadedAt } : {}),
  });

  const escalateToSignal = (remainingMs) => {
    if (childExited || !child) return;
    try { child.stdin.end(); } catch { /* already gone */ }
    try { child.kill("SIGTERM"); } catch { /* already gone */ }
    const sigkillDelayMs = Math.max(50, remainingMs);
    stopTimer = setTimeout(() => {
      if (childExited || !child) return;
      forced = true;
      log.warn("native_peer_sigkill", { cname, timeoutMs: STOP_TIMEOUT_MS });
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
    }, sigkillDelayMs);
    stopTimer.unref?.();
  };

  const stop = (signal) => {
    if (stopping) return;
    stopping = true;
    leaseWatchdog?.stop();
    stopSignal = signal;
    stoppedAt = new Date().toISOString();
    const stopStartedAt = Date.now();
    log.info("native_peer_stopping", { cname, signal });

    const graceMs = computeGraceTimeoutMs(STOP_TIMEOUT_MS);
    const ackTimeoutMs = Math.min(1000, Math.max(100, Math.floor(graceMs / 2)));

    void (async () => {
      let res = null;
      try {
        const wsTarget = await resolveHostPiWsTarget({ homeDir: os.homedir(), env: process.env, timeoutMs: 400 });
        if (wsTarget) {
          res = await requestHostPiWsPeerShutdown(wsTarget, {
            instanceId,
            name: cname,
            project,
            timeoutMs: ackTimeoutMs,
            senderSession: `supervisor:${process.pid}`,
            reason: `supervisor_${signal}`,
            shutdownToken,
          });
        }
      } catch { /* escalate to signal */ }

      if (childExited) return;
      if (res?.ok) {
        shutdownMode = "rpc-graceful";
        log.info("native_peer_graceful_shutdown_acked", { cname, signal, busy: res.busy, graceMs });
        const remainingGraceMs = Math.max(50, graceMs - (Date.now() - stopStartedAt));
        graceTimer = setTimeout(() => {
          if (childExited) return;
          shutdownMode = "signal";
          log.warn("native_peer_graceful_shutdown_timeout", { cname, signal, timeoutMs: graceMs });
          escalateToSignal(STOP_TIMEOUT_MS - (Date.now() - stopStartedAt));
        }, remainingGraceMs);
        graceTimer.unref?.();
        return;
      }
      shutdownMode = "signal";
      log.debug("native_peer_graceful_shutdown_fallback", {
        cname,
        signal,
        reason: res?.reason ?? "ws_hub_unavailable",
        error: res?.error ?? null,
      });
      escalateToSignal(STOP_TIMEOUT_MS - (Date.now() - stopStartedAt));
    })();
  };

  // Register termination handlers before spawning the child or writing statePath (#1756).
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGHUP", () => stop("SIGHUP"));

  const spawnNativeChild = ({ isReload, resumeSession }) => {
    const spawnArgs = buildNativeArgs({ isReload, resumeSession });
    const childEnv = isReload ? { ...env, PI_PEER_RELOADED: "1" } : env;
    childExited = false;
    let nextChild;
    try {
      nextChild = spawn("pi", spawnArgs, { cwd, env: childEnv, stdio: ["pipe", "pipe", "pipe"] });
    } catch (error) {
      log.error("native_peer_start_failed", { cname, isReload, error: error?.message ?? String(error) });
      process.exit(1);
    }
    child = nextChild;

    nextChild.once("error", (error) => {
      if (child !== nextChild) return;
      childExited = true;
      if (graceTimer) clearTimeout(graceTimer);
      if (stopTimer) clearTimeout(stopTimer);
      log.error("native_peer_spawn_error", { cname, isReload, error: error?.message ?? String(error) });
      void writeStateRecord(baseFields(), { failedAt: new Date().toISOString(), failure: String(error?.message ?? error) })
        .finally(() => clearSupervisorStartupSlot().finally(() => process.exit(1)));
    });
    nextChild.once("spawn", () => {
      if (child !== nextChild || childExited) return;
      void writeStateRecord(baseFields());
      log.info(isReload ? "native_peer_reloaded" : "native_peer_started", {
        cname,
        supervisorPid: process.pid,
        childPid: nextChild.pid,
        reloadCount,
        provider: peerProvider || null,
        model: peerModel || null,
      });
    });

    nextChild.stderr.on("data", (data) => {
      const text = String(data);
      if (/bind failed|Unknown option|error/i.test(text)) {
        log.warn("native_peer_stderr", { cname, text: text.slice(0, 200).trim() });
      }
    });
    nextChild.stdout.on("data", () => { /* protocol stream: kept drained so the peer never blocks */ });

    nextChild.on("exit", (code, signal) => {
      if (child !== nextChild) return;
      childExited = true;
      if (graceTimer) clearTimeout(graceTimer);
      if (stopTimer) clearTimeout(stopTimer);
      void (async () => {
        if (code === PEER_RELOAD_EXIT_CODE && !stopping) {
          const { owned, preservedSessionId } = await preserveSessionAndCheckOwner();
          if (!owned) {
            await clearSupervisorStartupSlot();
            process.exit(0);
          }
          reloadCount += 1;
          lastReloadedAt = new Date().toISOString();
          const nextSession = preservedSessionId.piSessionId || session || null;
          log.info("native_peer_reloading", { cname, reloadCount, resumeSession: nextSession });
          spawnNativeChild({ isReload: true, resumeSession: nextSession });
          return;
        }
        log.info("native_peer_exited", { cname, code, signal, shutdownMode });
        const { owned, preservedSessionId } = await preserveSessionAndCheckOwner();
        if (!owned) {
          await clearSupervisorStartupSlot();
          process.exit(0);
        }
        const sessionField = preservedSessionId.piSessionId
          ? preservedSessionId
          : (capturedSessionId ? { piSessionId: capturedSessionId } : {});
        await writeStateRecord(baseFields(), {
          ...sessionField,
          ...(stopping ? { stoppedAt, stopSignal } : {}),
          ...(shutdownMode ? { shutdownMode } : {}),
          exitedAt: new Date().toISOString(),
          exitCode: code,
          exitSignal: signal,
          ...(forced ? { forced: true } : {}),
        });
        await clearSupervisorStartupSlot();
        process.exit(0);
      })();
    });
  };

  if (hubLeaseMs > 0 && remoteHubWatchUrl) {
    leaseWatchdog = createHubLeaseWatchdog({
      leaseMs: hubLeaseMs,
      probeHub: () => probeHubHealthUrl(remoteHubWatchUrl),
      onLeaseExpired: () => stop("LEASE_EXPIRED"),
      logger: log,
    });
    leaseWatchdog.start();
    log.info("native_peer_hub_lease_watchdog_armed", { cname, hubLeaseMs });
  }

  spawnNativeChild({ isReload: false, resumeSession: session || null });
}

if (sandbox === "podman") {
  void startPodmanPeer().catch((err) => {
    log.error("podman_peer_start_unhandled", { cname, project, error: err?.message ?? String(err) });
    process.exit(1);
  });
} else {
  startNativePeer();
}
}

if (isDirectExecution()) {
  runSupervisorCli();
}
