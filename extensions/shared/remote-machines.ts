/**
 * Remote machine pool management, hashed bearer token auth, image-status persistence,
 * and platform-safe config bundling (#1895, #1928, #1930).
 *
 * Transport is strictly Rex-only (`extensions/shared/rex-remote.ts`) — zero raw `ssh` binary calls.
 * Pure shared module — zero imports from higher extension layers (`orchestrator`,
 * `coms`, `pidash`, etc.) or `@earendil-works/*`.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import {
  formatHostForUrl,
  isLoopbackBindAddress,
  isWildcardBindAddress,
  normalizeIpAddress,
  parseBindAddress,
  resolveReachableUrl,
} from "./lan-host.js";

/** Minimum Pi version required for remote Podman peer images (matches `MIN_PI_VERSION` in `pi-version.ts`). */
export const REMOTE_MIN_PI_VERSION = "1.11.0";

export interface RemoteMachinesLogger {
  debug?(...args: unknown[]): void;
  info?(...args: unknown[]): void;
  warn?(...args: unknown[]): void;
  error?(...args: unknown[]): void;
}

export type RemoteMachineBackend = "podman";

/** Consistent fail-closed security error when a remote machine specifies a non-Podman backend. */
export function formatUnsupportedRemoteBackendError(alias: string, backend: unknown): string {
  const rendered = typeof backend === "string" ? `"${backend}"` : String(backend);
  return `Machine "${alias}": unsandboxed remote backend ${rendered} is disabled for security; remote machines require backend "podman".`;
}

export type RexMissingEnd = "none" | "local" | "remote" | "both";

export type RexReleaseChannel = "stable" | "preview" | "snapshot";

export type RexUserActionReason =
  | "version_mismatch"
  | "local_outdated"
  | "active_peers"
  | "sudo_password_required"
  | "unsupported_platform"
  | "manual_restart_required"
  | "version_still_mismatched"
  | "restart_failed"
  | (string & {});

export interface RexUserAction {
  title: string;
  reason: RexUserActionReason;
  summary: string;
  steps: string[];
  command: string;
}

export interface RemoteMachineRexStatus {
  ok: boolean;
  target: string;
  localOk: boolean;
  remoteOk: boolean | null;
  missing: RexMissingEnd;
  localVersion: string | null;
  remoteVersion: string | null;
  apiRev: number | null;
  localApiRev?: number | null;
  localSupportedApiMin?: number | null;
  localSupportedApiMax?: number | null;
  hostId?: string | null;
  error: string | null;
  versionMismatch?: boolean;
  localNormalizedVersion?: string | null;
  remoteNormalizedVersion?: string | null;
  channel?: RexReleaseChannel;
  userAction?: RexUserAction | null;
}

export type RexSyncStatus =
  | "up_to_date"
  | "synced"
  | "restart_required"
  | "user_action_required"
  | "failed";

export type RexSyncReason =
  | "up_to_date"
  | "synced"
  | "local_outdated"
  | "active_peers"
  | "manual_restart_required"
  | "sudo_password_required"
  | "unsupported_platform"
  | "local_rex_missing"
  | "remote_rex_unreachable"
  | "upgrade_failed"
  | "version_still_mismatched"
  | "restart_failed";

export type RexSyncInstallKind = "user_local" | "rpm" | "deb" | "system_unknown" | "unknown";

export interface SyncRemoteRexResult {
  ok: boolean;
  alias: string;
  target: string;
  status: RexSyncStatus;
  reason: RexSyncReason;
  localVersion: string | null;
  remoteVersionBefore: string | null;
  remoteVersionAfter: string | null;
  channel: RexReleaseChannel;
  installKind?: RexSyncInstallKind;
  restarted: boolean;
  activePeers?: string[];
  userAction?: RexUserAction | null;
  error?: string | null;
  rexStatus?: RemoteMachineRexStatus | null;
  durationMs: number;
}

export interface RemoteMachineRecord {
  alias: string;
  host: string;
  port: number;
  user: string;
  identityFile?: string;
  backend: RemoteMachineBackend;
  maxPeers: number;
  enabled: boolean;
  tokenHash: string;
  verifySourceIp?: boolean;
  createdAt: string;
  /** Optional Rex native host ID (`host:<uuid>`) when imported from Rex (#2007). */
  rexId?: string;
  /** Optional Rex server `host_id` when imported from Rex (#2007). */
  rexHostId?: string;
  /** Original Rex host label (before alias sanitization) when imported from Rex (#2007). */
  rexLabel?: string;
  /** True when imported from a user-owned Rex host entry (never pushed back via `hosts.put`). */
  rexImported?: boolean;
  /** True once the user has explicitly set or confirmed `maxPeers` (omitted on silent auto-import, #2027). */
  maxPeersConfirmed?: boolean;
}

/** Validated Rex/SSH connection coordinates needed exclusively to stop an already-running remote peer. */
export type RemoteMachineTeardownTarget = Pick<
  RemoteMachineRecord,
  "alias" | "host" | "port" | "user" | "identityFile"
>;

export interface RedactedRemoteMachineRecord {
  alias: string;
  host: string;
  port: number;
  user: string;
  identityFile?: string;
  backend: RemoteMachineBackend;
  maxPeers: number;
  enabled: boolean;
  hasToken: boolean;
  verifySourceIp?: boolean;
  createdAt: string;
  rexId?: string;
  rexHostId?: string;
  rexLabel?: string;
  rexImported?: boolean;
  maxPeersConfirmed?: boolean;
}

export interface BuildRemoteAttachOptions {
  /** Container name on the remote Podman host. */
  containerName?: string;
}

export interface RemoteMachineProbeVersions {
  podman?: string | null;
}

export type RemotePodmanImageSyncMethod = "already_present" | "remote_build";

export type RemoteImageSyncState = "idle" | "syncing" | "ready" | "missing" | "error";

export interface RemoteMachineImageStatus {
  targetImage: string | null;
  imagePresent: boolean | null;
  remoteImages?: string[];
  syncState: RemoteImageSyncState;
  syncMethod?: RemotePodmanImageSyncMethod | null;
  lastCheckedAt?: string | null;
  lastSyncedAt?: string | null;
  error?: string | null;
}

export interface RemoteMachineProbeResult {
  ok: boolean;
  alias: string;
  backend: RemoteMachineBackend;
  rexStatus?: RemoteMachineRexStatus;
  rexOk: boolean;
  backendOk: boolean;
  reverseHubOk: boolean;
  hubProbeUrl: string;
  versions: RemoteMachineProbeVersions;
  /** Resolved content-hashed target image tag (e.g. `localhost/pi-peer:<hash>`). */
  targetImage?: string | null;
  /** Whether `targetImage` exists on the remote Podman host. */
  imagePresent?: boolean;
  /** Existing `localhost/pi-peer:*` tags found on the remote Podman host. */
  remoteImages?: string[];
  errors: string[];
  latencyMs: number;
}

export interface ConfigBundleEntry {
  /** Destination path relative to remote agent dir (or `home/.gitconfig`, `home/.gitignore`). */
  relPath: string;
  /** Absolute source path on local host. */
  sourcePath: string;
  /** Target POSIX file mode (e.g. `0o600` for `auth.json`). */
  mode: number;
  /** File byte size. */
  size: number;
}

export interface ConfigBundleManifest {
  files: ConfigBundleEntry[];
  excluded: string[];
  totalBytes: number;
}

export const REMOTE_MACHINE_ALIAS_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
export const REMOTE_MACHINE_TOKEN_HASH_RE = /^sha256:([0-9a-f]{64})$/i;
export const DEFAULT_SSH_PORT = 22;
export const DEFAULT_REMOTE_MAX_PEERS = 4;
/** Default maxPeers assigned to machines auto-imported from Rex (disabled by default, editable via machines.update). */
export const DEFAULT_REX_IMPORT_MAX_PEERS = 2;
export const MAX_REMOTE_MAX_PEERS = 128;

export interface NormalizedRexImportMaxPeers {
  fallbackMaxPeers: number;
  hasExplicitScalar: boolean;
  byAlias: Map<string, number>;
}

/**
 * Validate scalar `maxPeers` and optional per-host `maxPeersByAlias` for `machines.import_rex` (#2027).
 * Keys in `maxPeersByAlias` match host alias or label case-insensitively.
 */
export function normalizeRexImportMaxPeersOptions(opts: {
  maxPeers?: unknown;
  maxPeersByAlias?: unknown;
}): { ok: true; value: NormalizedRexImportMaxPeers } | { ok: false; error: string } {
  let fallbackMaxPeers = DEFAULT_REX_IMPORT_MAX_PEERS;
  let hasExplicitScalar = false;
  if (opts.maxPeers !== undefined) {
    if (
      typeof opts.maxPeers !== "number" ||
      !Number.isInteger(opts.maxPeers) ||
      opts.maxPeers < 1 ||
      opts.maxPeers > MAX_REMOTE_MAX_PEERS
    ) {
      return {
        ok: false,
        error: `maxPeers must be an integer between 1 and ${MAX_REMOTE_MAX_PEERS}`,
      };
    }
    fallbackMaxPeers = opts.maxPeers;
    hasExplicitScalar = true;
  }

  const byAlias = new Map<string, number>();
  if (opts.maxPeersByAlias !== undefined) {
    if (
      !opts.maxPeersByAlias ||
      typeof opts.maxPeersByAlias !== "object" ||
      Array.isArray(opts.maxPeersByAlias)
    ) {
      return {
        ok: false,
        error: "maxPeersByAlias must be a plain object mapping host alias or label to maxPeers",
      };
    }
    for (const [rawKey, rawVal] of Object.entries(opts.maxPeersByAlias as Record<string, unknown>)) {
      const normKey = rawKey.trim().toLowerCase();
      if (!normKey) {
        return { ok: false, error: "maxPeersByAlias keys must be non-empty strings" };
      }
      if (
        typeof rawVal !== "number" ||
        !Number.isInteger(rawVal) ||
        rawVal < 1 ||
        rawVal > MAX_REMOTE_MAX_PEERS
      ) {
        return {
          ok: false,
          error: `maxPeersByAlias["${rawKey}"] must be an integer between 1 and ${MAX_REMOTE_MAX_PEERS}`,
        };
      }
      const prev = byAlias.get(normKey);
      if (prev !== undefined && prev !== rawVal) {
        return {
          ok: false,
          error: `maxPeersByAlias has conflicting values for "${rawKey}"`,
        };
      }
      byAlias.set(normKey, rawVal);
    }
  }

  return {
    ok: true,
    value: { fallbackMaxPeers, hasExplicitScalar, byAlias },
  };
}

/** Resolve effective `maxPeers` for a discovered Rex host entry (alias/label lookup -> scalar fallback -> default). */
export function resolveRexImportMaxPeers(
  entry: { alias: string; label: string },
  opts: NormalizedRexImportMaxPeers,
): { maxPeers: number; explicit: boolean } {
  const aliasMatch = opts.byAlias.get(entry.alias.trim().toLowerCase());
  if (aliasMatch !== undefined) {
    return { maxPeers: aliasMatch, explicit: true };
  }
  const labelMatch = opts.byAlias.get(entry.label.trim().toLowerCase());
  if (labelMatch !== undefined) {
    return { maxPeers: labelMatch, explicit: true };
  }
  return {
    maxPeers: opts.fallbackMaxPeers,
    explicit: opts.hasExplicitScalar,
  };
}

export interface RemoteMachineUpdatePatch {
  nextAlias?: unknown;
  host?: unknown;
  port?: unknown;
  user?: unknown;
  identityFile?: unknown;
  backend?: unknown;
  maxPeers?: unknown;
  enabled?: unknown;
  verifySourceIp?: unknown;
}

/**
 * Merge a partial update onto an existing `RemoteMachineRecord` while preserving
 * immutable token/creation fields, Rex import identity (`rexId`, `rexHostId`, `rexLabel`,
 * `rexImported`), and setting `maxPeersConfirmed` when `maxPeers` is explicitly updated
 * on a Rex-imported machine (#2027).
 */
export function mergeRemoteMachineUpdate(
  existing: RemoteMachineRecord,
  patch: RemoteMachineUpdatePatch,
): { ok: true; value: RemoteMachineRecord } | { ok: false; error: string } {
  return normalizeRemoteMachineEntry({
    alias: patch.nextAlias !== undefined ? patch.nextAlias : existing.alias,
    host: patch.host !== undefined ? patch.host : existing.host,
    port: patch.port !== undefined ? patch.port : existing.port,
    user: patch.user !== undefined ? patch.user : existing.user,
    identityFile: patch.identityFile !== undefined ? patch.identityFile : existing.identityFile,
    backend: patch.backend !== undefined ? patch.backend : existing.backend,
    maxPeers: patch.maxPeers !== undefined ? patch.maxPeers : existing.maxPeers,
    enabled: patch.enabled !== undefined ? patch.enabled : existing.enabled,
    tokenHash: existing.tokenHash,
    verifySourceIp: patch.verifySourceIp !== undefined ? patch.verifySourceIp : existing.verifySourceIp,
    createdAt: existing.createdAt,
    ...(existing.rexId ? { rexId: existing.rexId } : {}),
    ...(existing.rexHostId ? { rexHostId: existing.rexHostId } : {}),
    ...(existing.rexLabel ? { rexLabel: existing.rexLabel } : {}),
    ...(existing.rexImported ? { rexImported: true } : {}),
    ...((patch.maxPeers !== undefined && existing.rexImported) || existing.maxPeersConfirmed
      ? { maxPeersConfirmed: true }
      : {}),
  });
}
export const DEFAULT_REMOTE_HUB_LEASE_MS = 0;

const FLOATING_LATEST_TAG_RE = /:latest$/i;
const SAFE_PODMAN_IMAGE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,255}$/;

export function resolveRemoteMachineImageStatusPath(homeDir?: string): string {
  return path.join(homeDir ?? os.homedir(), ".pi", "run", "remote-machine-images");
}

export interface DismissedRexHostEntry {
  rexId?: string;
  rexHostId?: string;
  rexLabel?: string;
  alias?: string;
  host?: string;
  port?: number;
  dismissedAt: string;
}

/** Default path for storing dismissed auto-imported Rex hosts so removed entries do not re-appear on next open. */
export function resolveDismissedRexHostsPath(homeDir?: string): string {
  return path.join(homeDir ?? os.homedir(), ".pi", "run", "remote-machines-rex-dismissed.json");
}

export function readDismissedRexHosts(
  filePath: string = resolveDismissedRexHostsPath(),
): DismissedRexHostEntry[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is DismissedRexHostEntry =>
        Boolean(item) && typeof item === "object" && !Array.isArray(item),
    );
  } catch {
    return [];
  }
}

function writeDismissedRexHosts(
  entries: readonly DismissedRexHostEntry[],
  filePath: string,
  logger?: RemoteMachinesLogger,
): void {
  try {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(entries, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch (err: unknown) {
    logger?.debug?.("dismissed_rex_hosts_write_failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

function normalizeDismissedHostKey(rawHost: string | undefined): string {
  if (!rawHost) return "";
  const trimmed = rawHost.trim().toLowerCase();
  return trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
}

export function isDismissedRexHost(
  candidate: {
    id?: string | null;
    hostId?: string | null;
    label?: string | null;
    alias?: string | null;
    host?: string | null;
    port?: number | null;
  },
  dismissed: readonly DismissedRexHostEntry[],
): boolean {
  const cId = candidate.id?.trim() || "";
  const cHostId = candidate.hostId?.trim().toLowerCase() || "";
  const cLabel = candidate.label?.trim().toLowerCase() || "";
  const cAlias = candidate.alias?.trim().toLowerCase() || "";
  const cHost = normalizeDismissedHostKey(candidate.host ?? undefined);
  const cPort = typeof candidate.port === "number" ? candidate.port : null;

  return dismissed.some((d) => {
    if (cId && d.rexId && d.rexId === cId) return true;
    if (cHostId && d.rexHostId && d.rexHostId.toLowerCase() === cHostId) return true;
    if (cLabel && d.rexLabel && d.rexLabel.toLowerCase() === cLabel) return true;
    if (cAlias && d.alias && d.alias.toLowerCase() === cAlias) return true;
    if (cHost && cPort !== null && d.host && d.port === cPort && normalizeDismissedHostKey(d.host) === cHost) {
      return true;
    }
    return false;
  });
}

export function recordDismissedRexHost(
  machine: Pick<RemoteMachineRecord, "alias" | "host" | "port" | "rexId" | "rexHostId" | "rexLabel">,
  filePath: string = resolveDismissedRexHostsPath(),
  logger?: RemoteMachinesLogger,
): void {
  const current = readDismissedRexHosts(filePath);
  const nextEntry: DismissedRexHostEntry = {
    ...(machine.rexId ? { rexId: machine.rexId } : {}),
    ...(machine.rexHostId ? { rexHostId: machine.rexHostId } : {}),
    ...(machine.rexLabel ? { rexLabel: machine.rexLabel } : {}),
    alias: machine.alias,
    host: machine.host,
    port: machine.port,
    dismissedAt: new Date().toISOString(),
  };
  const filtered = current.filter(
    (d) =>
      !isDismissedRexHost(
        {
          id: machine.rexId ?? null,
          hostId: machine.rexHostId ?? null,
          label: machine.rexLabel ?? null,
          alias: machine.alias,
          host: machine.host,
          port: machine.port,
        },
        [d],
      ),
  );
  filtered.push(nextEntry);
  writeDismissedRexHosts(filtered, filePath, logger);
}

export function clearDismissedRexHosts(
  candidates: ReadonlyArray<{
    id?: string | null;
    hostId?: string | null;
    label?: string | null;
    alias?: string | null;
    host?: string | null;
    port?: number | null;
  }>,
  filePath: string = resolveDismissedRexHostsPath(),
  logger?: RemoteMachinesLogger,
): void {
  if (candidates.length === 0) return;
  const current = readDismissedRexHosts(filePath);
  if (current.length === 0) return;
  const remaining = current.filter((d) => !candidates.some((c) => isDismissedRexHost(c, [d])));
  if (remaining.length !== current.length) {
    writeDismissedRexHosts(remaining, filePath, logger);
  }
}

function resolveStatusDir(statusPath: string): string {
  return statusPath.endsWith(".json") ? statusPath.slice(0, -".json".length) : statusPath;
}

/** Longer than the slowest image sync: the remote build alone may take 20 minutes. */
const IMAGE_SYNC_ABANDONED_MS = 60 * 60 * 1000;

export function readRemoteMachineImageStatuses(
  statusPath: string = resolveRemoteMachineImageStatusPath(),
): Record<string, RemoteMachineImageStatus> {
  const dir = resolveStatusDir(statusPath);
  const out: Record<string, RemoteMachineImageStatus> = {};
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const alias = entry.name.slice(0, -".json".length);
      if (!REMOTE_MACHINE_ALIAS_RE.test(alias)) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(dir, entry.name), "utf8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const status = parsed as RemoteMachineImageStatus;
          // A process that stopped during a sync leaves "syncing" behind, which would block every later probe result.
          const abandoned = status.syncState === "syncing" &&
            !(Date.parse(status.lastCheckedAt ?? "") > Date.now() - IMAGE_SYNC_ABANDONED_MS);
          out[alias] = abandoned ? { ...status, syncState: "error", error: "Image sync was interrupted" } : status;
        }
      } catch {
        /* ignore malformed entry */
      }
    }
  } catch {
    /* directory not initialized yet */
  }
  return out;
}

export function updateRemoteMachineImageStatus(
  alias: string,
  status: RemoteMachineImageStatus,
  statusPath: string = resolveRemoteMachineImageStatusPath(),
  logger?: RemoteMachinesLogger,
): void {
  if (!REMOTE_MACHINE_ALIAS_RE.test(alias)) return;
  try {
    const dir = resolveStatusDir(statusPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const dst = path.join(dir, `${alias}.json`);
    const tmpPath = `${dst}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(status, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmpPath, dst);
  } catch (err: unknown) {
    logger?.debug?.("remote_machine_image_status_persist_failed", {
      alias,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export function buildRemoteMachineImageStatusView(
  alias: string,
  targetTag: string | null,
  persistedMap: Record<string, RemoteMachineImageStatus>,
  opts: { remoteCaller?: boolean } = {},
): RemoteMachineImageStatus {
  const persisted = persistedMap[alias];
  if (!persisted) {
    return {
      targetImage: targetTag,
      imagePresent: null,
      syncState: "idle",
    };
  }
  const sameTarget = !targetTag || persisted.targetImage === targetTag;
  const remoteImages = Array.isArray(persisted.remoteImages) ? persisted.remoteImages : undefined;
  const imagePresent = sameTarget
    ? (persisted.imagePresent ?? null)
    : remoteImages && targetTag
      ? remoteImages.includes(targetTag)
      : null;
  const syncState = sameTarget
    ? persisted.syncState
    : persisted.syncState === "syncing"
      ? "syncing"
      : imagePresent === true
        ? "ready"
        : imagePresent === false
          ? "missing"
          : "idle";
  return {
    targetImage: targetTag ?? persisted.targetImage ?? null,
    imagePresent,
    ...(remoteImages ? { remoteImages } : {}),
    syncState,
    ...(persisted.syncMethod !== undefined ? { syncMethod: persisted.syncMethod } : {}),
    ...(persisted.lastCheckedAt !== undefined ? { lastCheckedAt: persisted.lastCheckedAt } : {}),
    ...(persisted.lastSyncedAt !== undefined ? { lastSyncedAt: persisted.lastSyncedAt } : {}),
    ...(!opts.remoteCaller && persisted.error ? { error: persisted.error } : {}),
  };
}

export function validateExplicitRemotePodmanImage(raw: string): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed || !SAFE_PODMAN_IMAGE_REF_RE.test(trimmed)) {
    return { ok: false, error: `Invalid remote Podman image reference "${raw}"` };
  }
  if (FLOATING_LATEST_TAG_RE.test(trimmed) || !trimmed.includes(":")) {
    return {
      ok: false,
      error: `Remote Podman image "${trimmed}" must use an explicit content-hashed tag (never untagged or :latest)`,
    };
  }
  return { ok: true, value: trimmed };
}

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SAFE_HOST_RE = /^[A-Za-z0-9._:\[\]-]{1,253}$/;
const SAFE_USER_RE = /^[A-Za-z0-9._-]{1,64}$/;
const FORBIDDEN_RAW_TOKEN_FIELDS = ["token", "plaintextToken", "rawToken", "bearerToken"] as const;

const BUNDLE_EXCLUDED_DIRS = new Set([
  "node_modules",
  ".git",
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".venv",
  "venv",
  "dist",
  "build",
  "bin",
  "__pycache__",
  "cache",
  ".cache",
  "logs",
  "tmp",
  "run",
  "npm",
]);

const BUNDLE_EXCLUDED_EXTENSIONS = new Set([
  ".node",
  ".so",
  ".dylib",
  ".dll",
  ".exe",
  ".bin",
  ".wasm",
  ".o",
  ".a",
  ".pyc",
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".jks",
  ".kdbx",
  ".sqlite",
  ".sqlite3",
  ".db",
  ".log",
  ".lock",
]);

const BUNDLE_EXCLUDED_FILE_RE =
  /^(?:\.env(?:\..+)?|.*\.env|id_(?:rsa|ed25519|ecdsa|dsa)(?:\..+)?|authorized_keys|known_hosts|secrets\.jsonc?|.*\.bak(?:\..+)?|.*\.tmp(?:\..+)?|\.approval-hmac-key)$/i;

/** Folders with keys and logins, relative to the home folder. */
const SECRET_HOME_PATH_RE =
  /^\.(?:ssh|aws|gnupg|kube|docker|password-store|pki|vault-token|netrc|npmrc|pypirc|git-credentials|config\/(?:gh|gcloud|hub|op|1Password)|local\/share\/keyrings)(?:\/|$)/;

const DEFAULT_MAX_BUNDLE_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB per config/doc file

// ── URL & Alias Validation ──────────────────────────────────────────

/**
 * Validate and normalize a remote WS hub URL (`ws://` or `wss://`).
 * Rejects non-WS schemes, embedded credentials, whitespace, control characters, and empty hosts.
 */
export function parseRemoteWsUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  if (CONTROL_CHAR_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") return null;
  if (!parsed.hostname) return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.search || parsed.hash) return null;
  if (parsed.pathname !== "" && parsed.pathname !== "/" && parsed.pathname !== "/ws/peer") return null;
  if (parsed.port) {
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
  }
  return trimmed;
}

/** Validate a remote machine alias against `^[a-z0-9][a-z0-9._-]{0,31}$`. */
export function validateRemoteMachineAlias(
  alias: unknown,
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof alias !== "string") {
    return { ok: false, error: "Machine alias must be a string" };
  }
  const trimmed = alias.trim();
  if (!REMOTE_MACHINE_ALIAS_RE.test(trimmed)) {
    return {
      ok: false,
      error: `Invalid machine alias "${trimmed}": must match ^[a-z0-9][a-z0-9._-]{0,31}$ (1–32 lowercase alphanumeric/._- chars)`,
    };
  }
  return { ok: true, value: trimmed };
}

/**
 * Sanitize an arbitrary remote peer hostname into a strict lowercase machine alias slug
 * validated via `validateRemoteMachineAlias` (fallback `"remote"`).
 */
export function sanitizeRemoteHostnameToAlias(rawHostname: unknown): string {
  if (typeof rawHostname !== "string") return "remote";
  const cleaned = rawHostname
    .replace(/[\x00-\x1f\x7f]/g, "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-{2,}/g, "-")
    .slice(0, 32)
    .replace(/[-._]+$/, "");
  const check = validateRemoteMachineAlias(cleaned);
  return check.ok ? check.value : "remote";
}

// ── Token Hashing & Constant-Time Verification ──────────────────────

/** Compute the canonical persisted SHA-256 digest (`sha256:<64-hex>`) for a machine bearer token. */
export function hashMachineToken(rawToken: string): string {
  if (typeof rawToken !== "string" || rawToken.length === 0) {
    throw new Error("Machine token must be a non-empty string");
  }
  const hex = crypto.createHash("sha256").update(rawToken, "utf8").digest("hex");
  return `sha256:${hex}`;
}

/** Verify a raw bearer token against a `sha256:<hex>` hash using constant-time `crypto.timingSafeEqual`. */
export function verifyMachineToken(rawToken: string, tokenHash: string): boolean {
  if (typeof rawToken !== "string" || rawToken.length === 0) return false;
  if (typeof tokenHash !== "string") return false;
  const match = REMOTE_MACHINE_TOKEN_HASH_RE.exec(tokenHash.trim());
  if (!match) return false;
  const expected = Buffer.from(match[1]!, "hex");
  const candidate = crypto.createHash("sha256").update(rawToken, "utf8").digest();
  if (candidate.length !== expected.length) return false;
  return crypto.timingSafeEqual(candidate, expected);
}

/**
 * Mint a new 256-bit remote machine bearer token.
 * Callers MUST show `plaintextToken` once to the user and persist ONLY `tokenHash`.
 */
export function mintRemoteMachineToken(): { plaintextToken: string; tokenHash: string } {
  const plaintextToken = `pirm_${crypto.randomBytes(32).toString("base64url")}`;
  const tokenHash = hashMachineToken(plaintextToken);
  return { plaintextToken, tokenHash };
}

/** Mint a reusable 256-bit static hub token (`pi_ws_hub_token`) for zero-registration `/ws/peer` auth. */
export function mintStaticHubToken(): string {
  return `pihub_${crypto.randomBytes(32).toString("base64url")}`;
}

/**
 * Verify a candidate bearer token against the configured `pi_ws_hub_token` in constant time
 * (comparing SHA-256 digests via `crypto.timingSafeEqual` so custom tokens of any length are safe).
 */
export function verifyStaticHubToken(rawToken: string, expectedToken: string): boolean {
  if (typeof rawToken !== "string" || rawToken.length === 0) return false;
  if (typeof expectedToken !== "string" || expectedToken.length === 0) return false;
  const candidateDigest = crypto.createHash("sha256").update(rawToken, "utf8").digest();
  const expectedDigest = crypto.createHash("sha256").update(expectedToken, "utf8").digest();
  return crypto.timingSafeEqual(candidateDigest, expectedDigest);
}

// ── Machine Record Normalization & Redaction ────────────────────────

/** Validate and normalize a single `remote_machines` record. Refuses raw bearer tokens. */
export function normalizeRemoteMachineEntry(
  raw: unknown,
): { ok: true; value: RemoteMachineRecord } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Remote machine entry must be an object" };
  }
  const obj = raw as Record<string, unknown>;

  for (const forbidden of FORBIDDEN_RAW_TOKEN_FIELDS) {
    if (forbidden in obj && obj[forbidden] !== undefined) {
      return {
        ok: false,
        error: `Remote machine entry must not store raw bearer tokens ("${forbidden}"); store only "tokenHash" (sha256:<hex>)`,
      };
    }
  }

  const aliasCheck = validateRemoteMachineAlias(obj.alias);
  if (!aliasCheck.ok) return aliasCheck;

  if (typeof obj.host !== "string" || CONTROL_CHAR_RE.test(obj.host)) {
    return { ok: false, error: `Machine "${aliasCheck.value}": host must be a valid hostname or IP` };
  }
  const host = obj.host.trim();
  if (!host || host.startsWith("-") || !SAFE_HOST_RE.test(host)) {
    return {
      ok: false,
      error: `Machine "${aliasCheck.value}": invalid host "${host}" (must be a hostname or IP without whitespace or leading '-')`,
    };
  }

  const rawPort = obj.port === undefined ? DEFAULT_SSH_PORT : obj.port;
  if (typeof rawPort !== "number" || !Number.isInteger(rawPort) || rawPort < 1 || rawPort > 65535) {
    return { ok: false, error: `Machine "${aliasCheck.value}": port must be an integer between 1 and 65535` };
  }

  if (typeof obj.user !== "string" || CONTROL_CHAR_RE.test(obj.user)) {
    return { ok: false, error: `Machine "${aliasCheck.value}": user must be a valid SSH username` };
  }
  const user = obj.user.trim();
  if (!user || user.startsWith("-") || !SAFE_USER_RE.test(user)) {
    return {
      ok: false,
      error: `Machine "${aliasCheck.value}": invalid SSH user "${user}"`,
    };
  }

  let identityFile: string | undefined;
  if (obj.identityFile !== undefined && obj.identityFile !== null && obj.identityFile !== "") {
    if (typeof obj.identityFile !== "string" || CONTROL_CHAR_RE.test(obj.identityFile)) {
      return { ok: false, error: `Machine "${aliasCheck.value}": identityFile must be a valid file path` };
    }
    const trimmedId = obj.identityFile.trim();
    if (trimmedId.startsWith("-")) {
      return { ok: false, error: `Machine "${aliasCheck.value}": identityFile must not start with '-'` };
    }
    if (trimmedId) identityFile = trimmedId;
  }

  const rawBackend = obj.backend === undefined ? "podman" : obj.backend;
  if (rawBackend !== "podman") {
    return { ok: false, error: formatUnsupportedRemoteBackendError(aliasCheck.value, rawBackend) };
  }

  const rawMaxPeers = obj.maxPeers === undefined ? DEFAULT_REMOTE_MAX_PEERS : obj.maxPeers;
  if (
    typeof rawMaxPeers !== "number" ||
    !Number.isInteger(rawMaxPeers) ||
    rawMaxPeers < 1 ||
    rawMaxPeers > MAX_REMOTE_MAX_PEERS
  ) {
    return {
      ok: false,
      error: `Machine "${aliasCheck.value}": maxPeers must be an integer between 1 and ${MAX_REMOTE_MAX_PEERS}`,
    };
  }

  const enabled = obj.enabled === undefined ? true : obj.enabled;
  if (typeof enabled !== "boolean") {
    return { ok: false, error: `Machine "${aliasCheck.value}": enabled must be a boolean` };
  }

  if (typeof obj.tokenHash !== "string") {
    return { ok: false, error: `Machine "${aliasCheck.value}": tokenHash is required (sha256:<64-hex>)` };
  }
  const hashMatch = REMOTE_MACHINE_TOKEN_HASH_RE.exec(obj.tokenHash.trim());
  if (!hashMatch) {
    return {
      ok: false,
      error: `Machine "${aliasCheck.value}": tokenHash must match sha256:<64-hex>`,
    };
  }
  const tokenHash = `sha256:${hashMatch[1]!.toLowerCase()}`;

  let verifySourceIp: boolean | undefined;
  if (obj.verifySourceIp !== undefined) {
    if (typeof obj.verifySourceIp !== "boolean") {
      return { ok: false, error: `Machine "${aliasCheck.value}": verifySourceIp must be a boolean` };
    }
    verifySourceIp = obj.verifySourceIp;
  }

  let createdAt: string;
  if (obj.createdAt === undefined) {
    createdAt = new Date().toISOString();
  } else if (typeof obj.createdAt === "string" && obj.createdAt.trim() && !CONTROL_CHAR_RE.test(obj.createdAt)) {
    createdAt = obj.createdAt.trim();
  } else {
    return { ok: false, error: `Machine "${aliasCheck.value}": createdAt must be a non-empty ISO timestamp` };
  }

  let rexId: string | undefined;
  if (obj.rexId !== undefined && obj.rexId !== null && obj.rexId !== "") {
    if (typeof obj.rexId !== "string" || CONTROL_CHAR_RE.test(obj.rexId) || obj.rexId.trim().length > 128) {
      return { ok: false, error: `Machine "${aliasCheck.value}": rexId must be a valid string (<= 128 chars)` };
    }
    const trimmed = obj.rexId.trim();
    if (trimmed) rexId = trimmed;
  }

  let rexHostId: string | undefined;
  if (obj.rexHostId !== undefined && obj.rexHostId !== null && obj.rexHostId !== "") {
    if (typeof obj.rexHostId !== "string" || CONTROL_CHAR_RE.test(obj.rexHostId) || obj.rexHostId.trim().length > 128) {
      return { ok: false, error: `Machine "${aliasCheck.value}": rexHostId must be a valid string (<= 128 chars)` };
    }
    const trimmed = obj.rexHostId.trim();
    if (trimmed) rexHostId = trimmed;
  }

  let rexLabel: string | undefined;
  if (obj.rexLabel !== undefined && obj.rexLabel !== null && obj.rexLabel !== "") {
    if (typeof obj.rexLabel !== "string" || CONTROL_CHAR_RE.test(obj.rexLabel) || obj.rexLabel.trim().length > 64) {
      return { ok: false, error: `Machine "${aliasCheck.value}": rexLabel must be a valid string (<= 64 chars)` };
    }
    const trimmed = obj.rexLabel.trim();
    if (trimmed) rexLabel = trimmed;
  }

  let rexImported: boolean | undefined;
  if (obj.rexImported !== undefined) {
    if (typeof obj.rexImported !== "boolean") {
      return { ok: false, error: `Machine "${aliasCheck.value}": rexImported must be a boolean` };
    }
    if (obj.rexImported) rexImported = true;
  }

  let maxPeersConfirmed: boolean | undefined;
  if (obj.maxPeersConfirmed !== undefined) {
    if (typeof obj.maxPeersConfirmed !== "boolean") {
      return { ok: false, error: `Machine "${aliasCheck.value}": maxPeersConfirmed must be a boolean` };
    }
    if (obj.maxPeersConfirmed) maxPeersConfirmed = true;
  }

  return {
    ok: true,
    value: {
      alias: aliasCheck.value,
      host,
      port: rawPort,
      user,
      ...(identityFile ? { identityFile } : {}),
      backend: "podman",
      maxPeers: rawMaxPeers,
      enabled,
      tokenHash,
      ...(verifySourceIp !== undefined ? { verifySourceIp } : {}),
      createdAt,
      ...(rexId ? { rexId } : {}),
      ...(rexHostId ? { rexHostId } : {}),
      ...(rexLabel ? { rexLabel } : {}),
      ...(rexImported ? { rexImported: true } : {}),
      ...(maxPeersConfirmed ? { maxPeersConfirmed: true } : {}),
    },
  };
}

/** Validate and normalize an array of `remote_machines` records, rejecting duplicate aliases. */
export function normalizeRemoteMachinesList(
  raw: unknown,
  opts: { mode?: "strict" | "lenient"; logger?: RemoteMachinesLogger } = {},
): { ok: true; value: RemoteMachineRecord[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, error: "remote_machines must be an array of machine records" };
  }
  const mode = opts.mode ?? "strict";
  const out: RemoteMachineRecord[] = [];
  const seenAliases = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const res = normalizeRemoteMachineEntry(raw[i]);
    if (!res.ok) {
      if (mode === "lenient") {
        opts.logger?.warn?.("remote_machine_entry_skipped", { index: i, error: res.error });
        continue;
      }
      return { ok: false, error: `remote_machines[${i}]: ${res.error}` };
    }
    if (seenAliases.has(res.value.alias)) {
      if (mode === "lenient") {
        opts.logger?.warn?.("remote_machine_duplicate_alias_skipped", { alias: res.value.alias });
        continue;
      }
      return { ok: false, error: `remote_machines: duplicate alias "${res.value.alias}"` };
    }
    seenAliases.add(res.value.alias);
    out.push(res.value);
  }
  return { ok: true, value: out };
}

/**
 * Teardown-only lookup for `coms_peer_kill` that resolves strictly validated SSH/Rex
 * connection coordinates from raw global `remote_machines` entries — including legacy
 * `backend: "native"` records that are rejected from active use — so already-running
 * pre-upgrade peers can still be stopped via Rex.
 * NEVER use this helper for spawn, probe, attach, or authentication.
 */
export function findRemoteMachineForTeardown(
  rawMachines: unknown,
  alias: string,
): RemoteMachineTeardownTarget | undefined {
  if (!Array.isArray(rawMachines)) return undefined;
  const targetAlias = validateRemoteMachineAlias(alias);
  if (!targetAlias.ok) return undefined;
  for (const item of rawMachines) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const entryAlias = validateRemoteMachineAlias(obj.alias);
    if (!entryAlias.ok || entryAlias.value !== targetAlias.value) continue;
    if (typeof obj.host !== "string" || CONTROL_CHAR_RE.test(obj.host)) return undefined;
    const host = obj.host.trim();
    if (!host || host.startsWith("-") || !SAFE_HOST_RE.test(host)) return undefined;
    const rawPort = obj.port === undefined ? DEFAULT_SSH_PORT : obj.port;
    if (typeof rawPort !== "number" || !Number.isInteger(rawPort) || rawPort < 1 || rawPort > 65535) return undefined;
    if (typeof obj.user !== "string" || CONTROL_CHAR_RE.test(obj.user)) return undefined;
    const user = obj.user.trim();
    if (!user || user.startsWith("-") || !SAFE_USER_RE.test(user)) return undefined;
    let identityFile: string | undefined;
    if (obj.identityFile !== undefined && obj.identityFile !== null && obj.identityFile !== "") {
      if (typeof obj.identityFile !== "string" || CONTROL_CHAR_RE.test(obj.identityFile)) return undefined;
      const trimmedId = obj.identityFile.trim();
      if (trimmedId.startsWith("-")) return undefined;
      if (trimmedId) identityFile = trimmedId;
    }
    return {
      alias: entryAlias.value,
      host,
      port: rawPort,
      user,
      ...(identityFile ? { identityFile } : {}),
    };
  }
  return undefined;
}

/**
 * Redact a `RemoteMachineRecord` for API/RPC responses and logs.
 * NEVER exposes `tokenHash` (or raw tokens); also omits `identityFile` for remote callers.
 */
export function redactRemoteMachine(
  machine: RemoteMachineRecord,
  opts: { remoteCaller?: boolean } = {},
): RedactedRemoteMachineRecord {
  return {
    alias: machine.alias,
    host: machine.host,
    port: machine.port,
    user: machine.user,
    ...(!opts.remoteCaller && machine.identityFile ? { identityFile: machine.identityFile } : {}),
    backend: machine.backend,
    maxPeers: machine.maxPeers,
    enabled: machine.enabled,
    hasToken: Boolean(machine.tokenHash),
    ...(machine.verifySourceIp !== undefined ? { verifySourceIp: machine.verifySourceIp } : {}),
    createdAt: machine.createdAt,
    ...(!opts.remoteCaller && machine.rexId ? { rexId: machine.rexId } : {}),
    ...(!opts.remoteCaller && machine.rexHostId ? { rexHostId: machine.rexHostId } : {}),
    ...(!opts.remoteCaller && machine.rexLabel ? { rexLabel: machine.rexLabel } : {}),
    ...(machine.rexImported ? { rexImported: true } : {}),
    ...(machine.maxPeersConfirmed ? { maxPeersConfirmed: true } : {}),
  };
}

/**
 * Verify a peer's TCP `remoteAddress` against a machine's configured `host` (or DNS-resolved IPs).
 * Used when `machine.verifySourceIp === true`.
 */
export function verifyMachineSourceIp(
  remoteAddress: string | undefined | null,
  machineHost: string,
  resolvedIps?: readonly string[],
): boolean {
  const normRemote = normalizeIpAddress(remoteAddress);
  if (!normRemote) return false;
  const trimmedHost = machineHost.trim();
  const strippedHost =
    trimmedHost.startsWith("[") && trimmedHost.endsWith("]") ? trimmedHost.slice(1, -1) : trimmedHost;
  if (net.isIP(strippedHost) !== 0) {
    return normalizeIpAddress(strippedHost) === normRemote;
  }
  if (Array.isArray(resolvedIps) && resolvedIps.length > 0) {
    return resolvedIps.some((ip) => normalizeIpAddress(ip) === normRemote);
  }
  return false;
}

// ── SSH `-F /dev/null` Builders & Attach Commands ───────────────────

/** Shell-quote an argument safely for POSIX `/bin/sh` / `bash`. */
export function shellQuotePosix(arg: string): string {
  if (arg === "") return "''";
  return `'${arg.replace(/'/g, "'\\''")}'`;
}


/**
 * Derive a non-loopback hub `/api/health` probe URL and `/ws/peer` URL for remote machines.
 * Immediately fails with an actionable message if `pi_ws_bind` is loopback (`127.0.0.1` / `::1`).
 */
export function resolveHubProbeUrlForRemote(opts: {
  bind: string;
  port: number;
  interfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>;
}):
  | { ok: true; probeUrl: string; wsUrl: string; wsPeerUrl: string; host: string; port: number }
  | { ok: false; error: string } {
  const parsedBind = parseBindAddress(opts.bind);
  if (!parsedBind) {
    return {
      ok: false,
      error: `Invalid pi_ws_bind address "${opts.bind}". Set pi_ws_bind to a non-loopback LAN/Tailscale IP or 0.0.0.0 and restart pi-ws-server.`,
    };
  }
  if (isLoopbackBindAddress(parsedBind)) {
    return {
      ok: false,
      error: `pi-ws-server is bound to loopback (${parsedBind}); remote machines cannot reach it. Set global pi_ws_bind to a non-loopback IP or 0.0.0.0 (via /pi-config-settings) and run /pi-ws restart.`,
    };
  }
  if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) {
    return { ok: false, error: `Invalid pi-ws-server port: ${opts.port}` };
  }

  let host = parsedBind;
  if (isWildcardBindAddress(parsedBind)) {
    const reachable = resolveReachableUrl({
      bind: parsedBind,
      port: opts.port,
      interfaces: opts.interfaces,
    });
    if (isLoopbackBindAddress(reachable.host)) {
      return {
        ok: false,
        error: `pi-ws-server is bound to ${parsedBind} but no non-loopback network interface IP was detected. Set pi_ws_bind to your explicit LAN/Tailscale IP and run /pi-ws restart.`,
      };
    }
    host = reachable.host;
  }

  const authority = `${formatHostForUrl(host)}:${opts.port}`;
  return {
    ok: true,
    host,
    port: opts.port,
    probeUrl: `http://${authority}/api/health`,
    wsUrl: `ws://${authority}`,
    wsPeerUrl: `ws://${authority}/ws/peer`,
  };
}

export type ProvisionRemoteHubConfigResult =
  | { ok: true; remoteSettingsPath: string; hubWsUrl: string }
  | { ok: false; error: string };


export type SyncRemotePodmanImageResult =
  | {
      ok: true;
      alias: string;
      targetImage: string;
      method: RemotePodmanImageSyncMethod;
      durationMs: number;
    }
  | {
      ok: false;
      alias: string;
      targetImage: string | null;
      method?: RemotePodmanImageSyncMethod;
      command?: string;
      exitCode?: number | null;
      stderr?: string;
      error: string;
      durationMs: number;
    };


// ── Platform-Safe Config Bundle Collector ───────────────────────────

function isBinaryFile(filePath: string): boolean {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(512);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead === 0) return false;
    // ELF (\x7fELF)
    if (bytesRead >= 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return true;
    // Mach-O / Fat binary
    if (bytesRead >= 4) {
      const magic = buf.readUInt32BE(0);
      if (
        magic === 0xfeedface ||
        magic === 0xfeedfacf ||
        magic === 0xcefaedfe ||
        magic === 0xcffaedfe ||
        magic === 0xcafebabe
      ) {
        return true;
      }
    }
    // Windows PE (MZ)
    if (bytesRead >= 2 && buf[0] === 0x4d && buf[1] === 0x5a) return true;
    // NUL byte heuristic for compiled binaries / archives
    for (let i = 0; i < bytesRead; i++) {
      if (buf[i] === 0) return true;
    }
    return false;
  } catch {
    return true;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

function realPathOr(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

/** The remote machine gets this package in its own way. */
function isPiConfigPackage(dir: string): boolean {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"))?.name === "pi-orchestrator-config";
  } catch {
    return false;
  }
}

function isExcludedBundleFileName(name: string): boolean {
  if (BUNDLE_EXCLUDED_FILE_RE.test(name)) return true;
  const ext = path.extname(name).toLowerCase();
  if (ext && BUNDLE_EXCLUDED_EXTENSIONS.has(ext)) return true;
  return false;
}

/**
 * Collect ONLY platform-safe configuration files for syncing to a remote machine:
 * - `settings.json`, `pi-config-settings.json`, `auth.json` (`0o600`), `models.json`
 * - `mcp.json` (`0o600`), the user's global instructions (`AGENTS.md`, `SYSTEM.md`, ...)
 * - `skills/`, `agents/`, `prompts/`, `rules/`, `extensions/` (text/config files only)
 * - `~/.gitconfig`, `~/.gitignore`
 *
 * Links are followed. Explicitly EXCLUDES `node_modules`, binaries, `~/.ssh`, `~/.aws`, `.env`, and keys/secrets,
 * also behind a link.
 */
export function collectPlatformSafeConfigBundle(
  agentDir: string,
  opts: { homeDir?: string; maxFileBytes?: number } = {},
): ConfigBundleManifest {
  const resolvedAgentDir = path.resolve(agentDir);
  const homeDir = path.resolve(opts.homeDir ?? os.homedir());
  const maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_BUNDLE_FILE_BYTES;

  const files: ConfigBundleEntry[] = [];
  const excluded: string[] = [];
  let totalBytes = 0;

  const realHome = realPathOr(homeDir);
  /** A link can have a harmless name and still lead to a key. */
  const leadsToSecret = (sourcePath: string): boolean => {
    const real = realPathOr(sourcePath);
    if (real === path.resolve(sourcePath)) return false;
    const isLogin = path.basename(real) !== path.basename(sourcePath) && /^(?:auth|\.credentials|mcp-auth)\.json$/i.test(path.basename(real));
    return isLogin || isExcludedBundleFileName(path.basename(real)) || SECRET_HOME_PATH_RE.test(path.relative(realHome, real));
  };

  const tryAddSingleFile = (sourcePath: string, relPath: string, mode: number): boolean => {
    let st: fs.Stats;
    try {
      st = fs.statSync(sourcePath);
    } catch {
      return false;
    }
    if (leadsToSecret(sourcePath)) {
      excluded.push(`${relPath} (link to a secret)`);
      return false;
    }
    if (!st.isFile()) return false;
    if (st.size > maxFileBytes) {
      excluded.push(`${relPath} (exceeds ${maxFileBytes} bytes)`);
      return false;
    }
    if (isBinaryFile(sourcePath)) {
      excluded.push(`${relPath} (binary)`);
      return false;
    }
    files.push({ relPath, sourcePath, mode, size: st.size });
    totalBytes += st.size;
    return true;
  };

  // Top-level agentDir config files
  tryAddSingleFile(path.join(resolvedAgentDir, "settings.json"), "settings.json", 0o644);
  // The file Pi itself reads comes first; the agent dir can hold an old copy.
  if (!tryAddSingleFile(path.join(homeDir, ".pi", "pi-config-settings.json"), "pi-config-settings.json", 0o644)) {
    tryAddSingleFile(path.join(resolvedAgentDir, "pi-config-settings.json"), "pi-config-settings.json", 0o644);
  }
  tryAddSingleFile(path.join(resolvedAgentDir, "auth.json"), "auth.json", 0o600);
  tryAddSingleFile(path.join(resolvedAgentDir, "models.json"), "models.json", 0o644);
  tryAddSingleFile(path.join(resolvedAgentDir, "mcp.json"), "mcp.json", 0o600);
  for (const name of ["AGENTS.override.md", "AGENTS.md", "CLAUDE.md", "SYSTEM.md", "APPEND_SYSTEM.md"]) {
    tryAddSingleFile(path.join(resolvedAgentDir, name), name, 0o644);
  }

  // Home git config files
  tryAddSingleFile(path.join(homeDir, ".gitconfig"), "home/.gitconfig", 0o644);
  tryAddSingleFile(path.join(homeDir, ".gitignore"), "home/.gitignore", 0o644);

  // Safe subdirectories under agentDir
  const walkSafeDir = (absDir: string, relPrefix: string, parents: readonly string[] = []): void => {
    const real = realPathOr(absDir);
    // A link to a folder above would go round for ever, or bring the whole home folder along.
    if (parents.includes(real) || realHome === real || realHome.startsWith(real + path.sep)) return;
    if (SECRET_HOME_PATH_RE.test(path.relative(realHome, real))) return;
    let dirEntries: fs.Dirent[];
    try {
      dirEntries = fs.readdirSync(absDir, { withFileTypes: true });
      if (isPiConfigPackage(absDir)) return;
    } catch {
      return;
    }
    dirEntries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of dirEntries) {
      const childAbs = path.join(absDir, entry.name);
      const childRel = `${relPrefix}/${entry.name}`;
      const isLink = entry.isSymbolicLink();
      const target = isLink ? fs.statSync(childAbs, { throwIfNoEntry: false }) : entry;
      if (!target) continue;
      if (target.isDirectory()) {
        if (isLink && leadsToSecret(childAbs)) {
          excluded.push(`${childRel}/ (link to a secret)`);
          continue;
        }
        if (BUNDLE_EXCLUDED_DIRS.has(entry.name)) {
          excluded.push(`${childRel}/ (excluded dir)`);
          continue;
        }
        walkSafeDir(childAbs, childRel, [...parents, real]);
        continue;
      }
      if (!target.isFile()) continue;
      if (isExcludedBundleFileName(entry.name)) {
        excluded.push(`${childRel} (excluded file)`);
        continue;
      }
      tryAddSingleFile(childAbs, childRel, 0o644);
    }
  };

  for (const sub of ["skills", "agents", "prompts", "rules", "extensions"] as const) {
    walkSafeDir(path.join(resolvedAgentDir, sub), sub);
  }

  return { files, excluded, totalBytes };
}

// ── Combined Local + Remote Peer Pool Capacity & Placement (#1970) ──

export type PeerPlacementPreference = "local" | "remote";

export interface PoolCapacitySide {
  active: number;
  /** `0` means unlimited (local pool when `coms_max_concurrent_peers === 0`). */
  max: number;
}

export interface PeerPoolMachineCapacity {
  alias: string;
  active: number;
  max: number;
  enabled: boolean;
}

export interface PeerPoolCapacityBreakdown {
  local: PoolCapacitySide;
  remote: PoolCapacitySide;
  /** Combined capacity: `max === 0` when local is unlimited (`local.max === 0`), else `local.max + remote.max`. */
  total: PoolCapacitySide;
  placementPreference: PeerPlacementPreference;
  machines: PeerPoolMachineCapacity[];
}

export function normalizePeerPlacementPreference(raw: unknown): PeerPlacementPreference {
  return raw === "remote" ? "remote" : "local";
}

export function computePeerPoolCapacity(args: {
  localActive: number;
  localMax: number;
  remoteMachinesEnabled: boolean;
  machines: readonly Pick<RemoteMachineRecord, "alias" | "maxPeers" | "enabled">[];
  remoteActiveByAlias?: ReadonlyMap<string, number> | Readonly<Record<string, number>> | null;
  placementPreference?: unknown;
}): PeerPoolCapacityBreakdown {
  const localMax = Number.isInteger(args.localMax) && args.localMax >= 0 ? args.localMax : 5;
  const localActive = Math.max(0, Math.floor(args.localActive || 0));
  const readAliasActive = (alias: string): number => {
    if (!args.remoteActiveByAlias) return 0;
    const raw =
      args.remoteActiveByAlias instanceof Map
        ? args.remoteActiveByAlias.get(alias)
        : (args.remoteActiveByAlias as Readonly<Record<string, number>>)[alias];
    return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
  };

  const machines: PeerPoolMachineCapacity[] = args.machines.map((m) => ({
    alias: m.alias,
    active: readAliasActive(m.alias),
    max: Math.max(1, Math.floor(m.maxPeers)),
    enabled: Boolean(m.enabled),
  }));

  // Count active remote peers across configured machines plus any untracked remote aliases
  // reported in remoteActiveByAlias so total.active never under-counts live remote peers.
  const countedAliases = new Set<string>();
  let remoteActive = 0;
  for (const m of machines) {
    countedAliases.add(m.alias);
    remoteActive += m.active;
  }
  if (args.remoteActiveByAlias) {
    const entries =
      args.remoteActiveByAlias instanceof Map
        ? [...args.remoteActiveByAlias.entries()]
        : Object.entries(args.remoteActiveByAlias);
    for (const [alias, count] of entries) {
      if (alias === "local" || countedAliases.has(alias)) continue;
      if (typeof count === "number" && Number.isFinite(count) && count > 0) {
        remoteActive += Math.floor(count);
      }
    }
  }

  const remoteMax = args.remoteMachinesEnabled
    ? machines.filter((m) => m.enabled).reduce((sum, m) => sum + m.max, 0)
    : 0;
  const totalActive = localActive + remoteActive;
  const totalMax = localMax === 0 ? 0 : localMax + remoteMax;

  return {
    local: { active: localActive, max: localMax },
    remote: { active: remoteActive, max: remoteMax },
    total: { active: totalActive, max: totalMax },
    placementPreference: normalizePeerPlacementPreference(args.placementPreference),
    machines,
  };
}

export function hasEligiblePoolCapacity(
  cap: PeerPoolCapacityBreakdown,
  remoteMachinesEnabled: boolean,
): boolean {
  if (cap.local.max === 0 || cap.local.active < cap.local.max) return true;
  if (!remoteMachinesEnabled) return false;
  return cap.machines.some((m) => m.enabled && m.active < m.max);
}

/**
 * Format a compact per-target capacity summary such as:
 * `40/40 peers active: local 20/20, build-host 20/20`.
 */
export function formatPoolCapacityBreakdown(
  cap: PeerPoolCapacityBreakdown,
  remoteMachinesEnabled: boolean,
): string {
  const localLabel = `local ${cap.local.active}/${cap.local.max === 0 ? "∞" : cap.local.max}`;
  const remoteParts = remoteMachinesEnabled
    ? cap.machines.filter((m) => m.enabled).map((m) => `${m.alias} ${m.active}/${m.max}`)
    : [];
  const totalMaxLabel = cap.total.max === 0 ? "∞" : String(cap.total.max);
  return `${cap.total.active}/${totalMaxLabel} peers active: ${[localLabel, ...remoteParts].join(", ")}`;
}

export type PeerSpawnCandidate =
  | { target: "local"; machine: "local"; maxPeers: number }
  | { target: "remote"; machine: string; maxPeers: number; remoteMachine: RemoteMachineRecord };

/**
 * Build the ordered list of eligible spawn candidates for an unpinned `coms_peer_spawn` call
 * (when the caller did not pass an explicit `machine` override).
 * Enabled remote machines are ordered by most free slots descending, tie-broken by alias.
 */
export function buildOrderedSpawnCandidates(args: {
  localMax: number;
  remoteMachinesEnabled: boolean;
  machines: readonly RemoteMachineRecord[];
  remoteActiveByAlias?: ReadonlyMap<string, number> | Readonly<Record<string, number>> | null;
  placementPreference?: unknown;
}): PeerSpawnCandidate[] {
  const localMax = Number.isInteger(args.localMax) && args.localMax >= 0 ? args.localMax : 5;
  const pref = normalizePeerPlacementPreference(args.placementPreference);
  const localCandidate: PeerSpawnCandidate = { target: "local", machine: "local", maxPeers: localMax };

  const readAliasActive = (alias: string): number => {
    if (!args.remoteActiveByAlias) return 0;
    const raw =
      args.remoteActiveByAlias instanceof Map
        ? args.remoteActiveByAlias.get(alias)
        : (args.remoteActiveByAlias as Readonly<Record<string, number>>)[alias];
    return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
  };

  const remoteCandidates: PeerSpawnCandidate[] = args.remoteMachinesEnabled
    ? args.machines
        .filter((m) => m.enabled)
        .map((m) => {
          const maxPeers = Math.max(1, Math.floor(m.maxPeers));
          const active = readAliasActive(m.alias);
          return {
            candidate: { target: "remote" as const, machine: m.alias, maxPeers, remoteMachine: m },
            freeSlots: maxPeers - active,
            alias: m.alias,
          };
        })
        .sort((a, b) => (b.freeSlots !== a.freeSlots ? b.freeSlots - a.freeSlots : a.alias.localeCompare(b.alias)))
        .map((entry) => entry.candidate)
    : [];

  return pref === "remote" ? [...remoteCandidates, localCandidate] : [localCandidate, ...remoteCandidates];
}
