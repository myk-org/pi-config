/**
 * Remote machine pool management, hashed bearer token auth, SSH `-F /dev/null`
 * preflight/attach builders, and platform-safe config bundling (#1895).
 *
 * Pure shared module — zero imports from higher extension layers (`orchestrator`,
 * `coms`, `pidash`, etc.) or `@earendil-works/*`.
 */

import { execFile, spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import {
  formatHostForUrl,
  isLoopbackBindAddress,
  isWildcardBindAddress,
  normalizeIpAddress,
  parseBindAddress,
  resolveReachableUrl,
} from "./lan-host.js";
import {
  IMAGE_REPO,
  parsePeerImageLines,
  resolvePackageRoot,
  resolveTargetPeerImageAsync,
  type TargetPeerImage,
} from "./podman-image-target.js";

const execFileAsync = promisify(execFile);

/** Minimum Pi version required on remote native machines (matches `MIN_PI_VERSION` in `pi-version.ts`). */
export const REMOTE_MIN_PI_VERSION = "1.8.0";

export interface RemoteMachinesLogger {
  debug?(...args: unknown[]): void;
  info?(...args: unknown[]): void;
  warn?(...args: unknown[]): void;
  error?(...args: unknown[]): void;
}

function parseSemverParts(v: string): { core: number[]; pre: string[] } {
  const noBuild = v.split("+")[0]!;
  const dashIdx = noBuild.indexOf("-");
  const coreStr = dashIdx >= 0 ? noBuild.slice(0, dashIdx) : noBuild;
  const preStr = dashIdx >= 0 ? noBuild.slice(dashIdx + 1) : "";
  return {
    core: coreStr.split(".").map(Number),
    pre: preStr ? preStr.split(".") : [],
  };
}

function compareSemverStrings(a: string, b: string): number {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  for (let i = 0; i < Math.max(pa.core.length, pb.core.length); i++) {
    const na = pa.core[i] || 0;
    const nb = pb.core[i] || 0;
    if (na !== nb) return na < nb ? -1 : 1;
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  for (let i = 0; i < Math.min(pa.pre.length, pb.pre.length); i++) {
    const ia = pa.pre[i]!;
    const ib = pb.pre[i]!;
    if (ia === ib) continue;
    const aNum = /^\d+$/.test(ia);
    const bNum = /^\d+$/.test(ib);
    if (aNum && bNum) return Number(ia) < Number(ib) ? -1 : 1;
    if (aNum !== bNum) return aNum ? -1 : 1;
    return ia < ib ? -1 : 1;
  }
  if (pa.pre.length === pb.pre.length) return 0;
  return pa.pre.length < pb.pre.length ? -1 : 1;
}

export type RemoteMachineBackend = "podman" | "native";

export type RemoteMachineTransport = "ssh" | "rex";

export type RexMissingEnd = "none" | "local" | "remote" | "both";

export interface RemoteMachineRexStatus {
  ok: boolean;
  target: string;
  localOk: boolean;
  remoteOk: boolean | null;
  missing: RexMissingEnd;
  localVersion: string | null;
  remoteVersion: string | null;
  apiRev: number | null;
  error: string | null;
}

export interface RemoteMachineRecord {
  alias: string;
  host: string;
  port: number;
  user: string;
  identityFile?: string;
  backend: RemoteMachineBackend;
  /** Optional per-machine transport override (`"ssh" | "rex"`). When omitted, inherits global `remote_machine_backend`. */
  transport?: RemoteMachineTransport;
  maxPeers: number;
  enabled: boolean;
  tokenHash: string;
  verifySourceIp?: boolean;
  createdAt: string;
}

export interface RedactedRemoteMachineRecord {
  alias: string;
  host: string;
  port: number;
  user: string;
  identityFile?: string;
  backend: RemoteMachineBackend;
  /** Optional per-machine transport override (`"ssh" | "rex"`). When omitted, inherits global `remote_machine_backend`. */
  transport?: RemoteMachineTransport;
  maxPeers: number;
  enabled: boolean;
  hasToken: boolean;
  verifySourceIp?: boolean;
  createdAt: string;
}

/** Resolve effective transport (`"ssh" | "rex"`) for a machine, preferring per-machine override over global setting. */
export function resolveEffectiveMachineTransport(
  machine: Pick<RemoteMachineRecord, "transport"> | null | undefined,
  globalBackend: RemoteMachineTransport = "ssh",
): RemoteMachineTransport {
  if (machine?.transport === "rex" || machine?.transport === "ssh") {
    return machine.transport;
  }
  return globalBackend === "rex" ? "rex" : "ssh";
}

export interface BuildRemoteAttachOptions {
  /** Container name when `machine.backend === "podman"`. */
  containerName?: string;
  /** Remote workspace directory when `machine.backend === "native"`. */
  workspaceDir?: string;
}

export interface RemoteMachineProbeVersions {
  podman?: string | null;
  node?: string | null;
  pi?: string | null;
  git?: string | null;
  uv?: string | null;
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
  transport?: RemoteMachineTransport;
  rexStatus?: RemoteMachineRexStatus;
  sshOk: boolean;
  backendOk: boolean;
  reverseHubOk: boolean;
  hubProbeUrl: string;
  versions: RemoteMachineProbeVersions;
  /** Resolved content-hashed target image tag (e.g. `localhost/pi-peer:<hash>`) for `podman` backend. */
  targetImage?: string | null;
  /** Whether `targetImage` exists on the remote Podman host (`podman` backend only). */
  imagePresent?: boolean;
  /** Existing `localhost/pi-peer:*` tags found on the remote Podman host (`podman` backend only). */
  remoteImages?: string[];
  errors: string[];
  latencyMs: number;
}

export interface ProbeRemoteMachineDeps {
  execFile?: (
    file: string,
    args: readonly string[],
    opts?: { timeout?: number; maxBuffer?: number; encoding?: BufferEncoding },
  ) => Promise<{ stdout: string; stderr: string }>;
  timeoutMs?: number;
  minPiVersion?: string;
  podmanImage?: string;
  baseImage?: string;
  piVersion?: string;
  packageRoot?: string;
  resolveTargetImage?: () => Promise<TargetPeerImage>;
  logger?: RemoteMachinesLogger;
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
export const MAX_REMOTE_MAX_PEERS = 128;
export const DEFAULT_REMOTE_PROBE_TIMEOUT_MS = 20_000;
export const DEFAULT_REMOTE_HUB_LEASE_MS = 300_000;

const FLOATING_LATEST_TAG_RE = /:latest$/i;
const SAFE_PODMAN_IMAGE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,255}$/;

export function resolveRemoteMachineImageStatusPath(homeDir?: string): string {
  return path.join(homeDir ?? os.homedir(), ".pi", "run", "remote-machine-images");
}

function resolveStatusDir(statusPath: string): string {
  return statusPath.endsWith(".json") ? statusPath.slice(0, -".json".length) : statusPath;
}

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
          out[alias] = parsed as RemoteMachineImageStatus;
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

function validateExplicitRemotePodmanImage(raw: string): { ok: true; value: string } | { ok: false; error: string } {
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
const SAFE_CONTAINER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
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

/** Return true when `alias` matches `^[a-z0-9][a-z0-9._-]{0,31}$`. */
export function isValidRemoteMachineAlias(alias: unknown): alias is string {
  return typeof alias === "string" && REMOTE_MACHINE_ALIAS_RE.test(alias);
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

  if (obj.backend !== "podman" && obj.backend !== "native") {
    return { ok: false, error: `Machine "${aliasCheck.value}": backend must be "podman" or "native"` };
  }

  let transport: RemoteMachineTransport | undefined;
  if (obj.transport !== undefined && obj.transport !== null && obj.transport !== "") {
    if (obj.transport !== "ssh" && obj.transport !== "rex") {
      return { ok: false, error: `Machine "${aliasCheck.value}": transport must be "ssh" or "rex"` };
    }
    transport = obj.transport;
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

  return {
    ok: true,
    value: {
      alias: aliasCheck.value,
      host,
      port: rawPort,
      user,
      ...(identityFile ? { identityFile } : {}),
      backend: obj.backend,
      ...(transport ? { transport } : {}),
      maxPeers: rawMaxPeers,
      enabled,
      tokenHash,
      ...(verifySourceIp !== undefined ? { verifySourceIp } : {}),
      createdAt,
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
    ...(machine.transport ? { transport: machine.transport } : {}),
    maxPeers: machine.maxPeers,
    enabled: machine.enabled,
    hasToken: Boolean(machine.tokenHash),
    ...(machine.verifySourceIp !== undefined ? { verifySourceIp: machine.verifySourceIp } : {}),
    createdAt: machine.createdAt,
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

/** Format the SSH `user@host` target (stripping IPv6 brackets as required by OpenSSH). */
export function formatSshDestination(machine: Pick<RemoteMachineRecord, "user" | "host">): string {
  const rawHost = machine.host.trim();
  const cleanHost = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  return `${machine.user.trim()}@${cleanHost}`;
}

/**
 * Build base OpenSSH CLI arguments for a remote machine.
 * ALWAYS starts with `-F /dev/null` so `~/.ssh/config` is NEVER consulted.
 */
export function buildSshBaseArgs(
  machine: Pick<RemoteMachineRecord, "host" | "port" | "user" | "identityFile">,
): string[] {
  const args: string[] = [
    "-F",
    "/dev/null",
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=accept-new",
    "-o",
    "ConnectTimeout=10",
    "-p",
    String(machine.port),
  ];
  const idFile = machine.identityFile?.trim();
  if (idFile) {
    args.push("-i", idFile);
  }
  return args;
}

/**
 * Build a copyable SSH login command matching `buildSshBaseArgs` (always `-F /dev/null`).
 * Set `includeIdentityFile: false` for remote callers so local private key paths are never exposed.
 */
export function buildMachineSshCommand(
  machine: Pick<RemoteMachineRecord, "host" | "port" | "user" | "identityFile">,
  opts: { includeIdentityFile?: boolean } = {},
): string {
  const effective = opts.includeIdentityFile === false ? { ...machine, identityFile: undefined } : machine;
  const sshArgs = buildSshBaseArgs(effective).map((a) =>
    /^[A-Za-z0-9._/:=-]+$/.test(a) ? a : shellQuotePosix(a),
  );
  const dest = formatSshDestination(machine);
  const formattedDest = /^[A-Za-z0-9._@:/-]+$/.test(dest) ? dest : shellQuotePosix(dest);
  return ["ssh", ...sshArgs, formattedDest].join(" ");
}

/**
 * Build a copyable shell command to interactively attach to a remote peer over SSH `-F /dev/null`.
 * - `podman`: `ssh -F /dev/null ... -t user@host podman exec -it <container> bash`
 * - `native`: `ssh -F /dev/null ... -t user@host 'cd <ws> && exec ${SHELL:-/bin/sh} -l'`
 */
export function buildRemoteAttachCommand(
  machine: Pick<RemoteMachineRecord, "host" | "port" | "user" | "identityFile" | "backend">,
  opts: BuildRemoteAttachOptions = {},
): string {
  const sshParts = ["ssh", ...buildSshBaseArgs(machine).map((a) => (/^[A-Za-z0-9._/:=-]+$/.test(a) ? a : shellQuotePosix(a))), "-t", shellQuotePosix(formatSshDestination(machine))];

  if (machine.backend === "podman") {
    const container = (opts.containerName ?? "").trim();
    if (!container || !SAFE_CONTAINER_RE.test(container)) {
      throw new Error(`Invalid container name for podman attach: "${container}"`);
    }
    return [...sshParts, "podman", "exec", "-it", shellQuotePosix(container), "bash"].join(" ");
  }

  const workspace = (opts.workspaceDir ?? "").trim();
  const remoteCmd = workspace
    ? `cd ${shellQuotePosix(workspace)} && exec "\${SHELL:-/bin/sh}" -l`
    : `exec "\${SHELL:-/bin/sh}" -l`;
  return [...sshParts, shellQuotePosix(remoteCmd)].join(" ");
}

// ── Bidirectional SSH Preflight Probe ───────────────────────────────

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

export interface ProvisionRemoteHubConfigDeps {
  sshBin?: string;
  timeoutMs?: number;
  logger?: RemoteMachinesLogger;
  runSsh?: (
    sshBin: string,
    args: readonly string[],
    stdinData: string,
    timeoutMs: number,
  ) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

/** Fixed-capacity tail buffer that retains the final `maxBytes` bytes of streaming output. */
class TailBuffer {
  private buf: Buffer = Buffer.alloc(0);
  private readonly maxBytes: number;
  constructor(maxBytes: number = 64 * 1024) {
    this.maxBytes = maxBytes;
  }
  push(chunk: Buffer): void {
    if (chunk.length >= this.maxBytes) {
      this.buf = Buffer.from(chunk.subarray(chunk.length - this.maxBytes));
      return;
    }
    const combined = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    this.buf = combined.length > this.maxBytes ? combined.subarray(combined.length - this.maxBytes) : combined;
  }
  toString(): string {
    return this.buf.toString("utf8");
  }
}

function defaultRunSshWithBinaryStdin(
  sshBin: string,
  args: readonly string[],
  stdinData: Buffer | string,
  timeoutMs: number,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(sshBin, [...args], { stdio: ["pipe", "pipe", "pipe"] });
    const stdoutBuf = new TailBuffer(64 * 1024);
    const stderrBuf = new TailBuffer(64 * 1024);
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill("SIGTERM"); } catch {}
      reject(new Error(`SSH command timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();

    child.stdout.on("data", (chunk: Buffer) => stdoutBuf.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrBuf.push(chunk));
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode: code ?? 1,
        stdout: stdoutBuf.toString(),
        stderr: stderrBuf.toString(),
      });
    });
    child.stdin.on("error", () => { /* handled via close/error */ });
    if (Buffer.isBuffer(stdinData)) {
      child.stdin.end(stdinData);
    } else {
      child.stdin.end(stdinData, "utf8");
    }
  });
}

function defaultRunSshWithStdin(
  sshBin: string,
  args: readonly string[],
  stdinData: string,
  timeoutMs: number,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return defaultRunSshWithBinaryStdin(sshBin, args, stdinData, timeoutMs);
}

function buildRemoteProvisionHubConfigScript(): string {
  const nodeCode = [
    "const fs=require('fs'),os=require('os'),path=require('path');",
    "const p=JSON.parse(fs.readFileSync(0,'utf8'));",
    "if(!p||typeof p.url!=='string'||typeof p.token!=='string')throw new Error('Invalid payload');",
    "const dir=path.join(os.homedir(),'.pi');",
    "fs.mkdirSync(dir,{recursive:true,mode:0o700});",
    "try{fs.chmodSync(dir,0o700);}catch{}",
    "const dst=path.join(dir,'pi-config-settings.json');",
    "let obj={};",
    "if(fs.existsSync(dst)){",
    "const raw=fs.readFileSync(dst,'utf8').trim();",
    "if(raw){const parsed=JSON.parse(raw);if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw new Error('Existing pi-config-settings.json is not a JSON object');obj=parsed;}",
    "}",
    "obj.pi_ws_remote_url=p.url;",
    "obj.pi_ws_remote_token=p.token;",
    "const tmp=dst+'.'+process.pid+'.'+Date.now()+'.tmp';",
    "try{fs.writeFileSync(tmp,JSON.stringify(obj,null,2)+'\\n',{encoding:'utf8',mode:0o600,flag:'wx'});try{fs.chmodSync(tmp,0o600);}catch{}fs.renameSync(tmp,dst);}catch(e){try{fs.unlinkSync(tmp);}catch{}throw e;}",
    "process.stdout.write('REMOTE_SETTINGS_PATH='+dst+'\\n');",
  ].join("");

  const pythonCode = [
    "import json,os,sys,time",
    "p=json.loads(sys.stdin.read())",
    "assert isinstance(p,dict) and isinstance(p.get('url'),str) and isinstance(p.get('token'),str)",
    "d=os.path.join(os.path.expanduser('~'),'.pi')",
    "os.makedirs(d,mode=0o700,exist_ok=True)",
    "try: os.chmod(d,0o700)",
    "except OSError: pass",
    "dst=os.path.join(d,'pi-config-settings.json')",
    "obj={}",
    "if os.path.exists(dst):",
    " raw=open(dst,'r',encoding='utf-8').read().strip()",
    " if raw:",
    "  parsed=json.loads(raw)",
    "  if not isinstance(parsed,dict): raise ValueError('Existing pi-config-settings.json is not a JSON object')",
    "  obj=parsed",
    "obj['pi_ws_remote_url']=p['url']",
    "obj['pi_ws_remote_token']=p['token']",
    "tmp=f'{dst}.{os.getpid()}.{int(time.time()*1000)}.tmp'",
    "fd=os.open(tmp,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)",
    "try:",
    " with os.fdopen(fd,'w',encoding='utf-8') as f: f.write(json.dumps(obj,indent=2)+'\\n')",
    " try: os.chmod(tmp,0o600)",
    " except OSError: pass",
    " os.replace(tmp,dst)",
    "except Exception:",
    " try: os.unlink(tmp)",
    " except OSError: pass",
    " raise",
    "sys.stdout.write('REMOTE_SETTINGS_PATH='+dst+'\\n')",
  ].join("\n");

  return [
    `if command -v node >/dev/null 2>&1; then exec node -e ${shellQuotePosix(nodeCode)};`,
    `elif command -v python3 >/dev/null 2>&1; then exec python3 -c ${shellQuotePosix(pythonCode)};`,
    `else echo 'Neither node nor python3 is installed on the remote machine' >&2; exit 127; fi`,
  ].join(" ");
}

/**
 * Automatically provision a remote machine's `~/.pi/pi-config-settings.json` over passwordless SSH
 * (`ssh -F /dev/null -o BatchMode=yes ...`), piping `{ url, token }` exclusively over SSH `stdin`
 * (never in CLI argv or remote process tables) and atomically merging into `0o600` settings.
 */
export async function provisionRemoteHubConfig(
  machine: Pick<RemoteMachineRecord, "alias" | "host" | "port" | "user" | "identityFile">,
  hubWsUrl: string,
  hubToken: string,
  deps: ProvisionRemoteHubConfigDeps = {},
): Promise<ProvisionRemoteHubConfigResult> {
  const normalizedUrl = parseRemoteWsUrl(hubWsUrl);
  if (!normalizedUrl) {
    return {
      ok: false,
      error: `Invalid hub WebSocket URL "${hubWsUrl}". Set global pi_ws_bind to a non-loopback IP or 0.0.0.0 and restart pi-ws-server.`,
    };
  }
  const parsedUrl = new URL(normalizedUrl);
  const urlHost = parsedUrl.hostname.replace(/^\[|\]$/g, "");
  if (isLoopbackBindAddress(urlHost)) {
    return {
      ok: false,
      error: `Hub URL "${normalizedUrl}" is loopback (${urlHost}); remote machines cannot reach it. Set global pi_ws_bind to a non-loopback IP or 0.0.0.0 and run /pi-ws restart.`,
    };
  }
  const trimmedToken = typeof hubToken === "string" ? hubToken.trim() : "";
  if (!trimmedToken || CONTROL_CHAR_RE.test(trimmedToken) || /\s/.test(trimmedToken)) {
    return { ok: false, error: "Hub token (pi_ws_hub_token) must be a non-empty token without whitespace" };
  }

  const sshBin = deps.sshBin ?? "ssh";
  const timeoutMs = deps.timeoutMs ?? DEFAULT_REMOTE_PROBE_TIMEOUT_MS;
  const runSsh = deps.runSsh ?? defaultRunSshWithStdin;
  const sshArgs = [
    ...buildSshBaseArgs(machine),
    formatSshDestination(machine),
    buildRemoteProvisionHubConfigScript(),
  ];
  const stdinPayload = JSON.stringify({ url: normalizedUrl, token: trimmedToken });

  try {
    const res = await runSsh(sshBin, sshArgs, stdinPayload, timeoutMs);
    if (res.exitCode !== 0) {
      const detail = (res.stderr || res.stdout || `ssh exited with code ${res.exitCode}`).trim();
      deps.logger?.warn?.("remote_hub_config_provision_failed", {
        alias: machine.alias,
        host: machine.host,
        exitCode: res.exitCode,
        error: detail.slice(0, 200),
      });
      return {
        ok: false,
        error: `SSH config sync to ${formatSshDestination(machine)}:${machine.port} failed: ${detail.slice(0, 300)}`,
      };
    }
    const kv = parseProbeKeyValues(res.stdout);
    const remoteSettingsPath = kv.get("REMOTE_SETTINGS_PATH") || "~/.pi/pi-config-settings.json";
    deps.logger?.info?.("remote_hub_config_provisioned", {
      alias: machine.alias,
      host: machine.host,
      hubWsUrl: normalizedUrl,
      remoteSettingsPath,
    });
    return { ok: true, remoteSettingsPath, hubWsUrl: normalizedUrl };
  } catch (err: any) {
    const detail = err instanceof Error ? err.message : String(err);
    deps.logger?.warn?.("remote_hub_config_provision_error", {
      alias: machine.alias,
      host: machine.host,
      error: detail.slice(0, 200),
    });
    return {
      ok: false,
      error: `SSH config sync to ${formatSshDestination(machine)}:${machine.port} failed: ${detail.slice(0, 300)}`,
    };
  }
}

function extractSemverToken(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const match = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(raw);
  return match ? match[1]! : null;
}

function buildRemoteProbeScript(
  backend: RemoteMachineBackend,
  hubProbeUrl: string,
  podmanImage?: string,
): string {
  const quotedUrl = shellQuotePosix(hubProbeUrl);
  const quotedImage = shellQuotePosix(podmanImage || "");
  const quotedRepo = shellQuotePosix(IMAGE_REPO);
  const backendLines =
    backend === "podman"
      ? [
          'printf "PODMAN_VER=%s\\n" "$(podman --version 2>/dev/null | head -n 1 || true)"',
          `if command -v podman >/dev/null 2>&1; then`,
          `  if podman image exists ${quotedImage} >/dev/null 2>&1; then printf "PODMAN_IMAGE_OK=1\\n"; else printf "PODMAN_IMAGE_OK=0\\n"; fi`,
          `  PODMAN_TAGS=$(podman images --format '{{.Repository}}:{{.Tag}}' ${quotedRepo} 2>/dev/null | tr '\\r\\n' ',' | sed 's/,$//' || true)`,
          `  printf "PODMAN_IMAGES=%s\\n" "$PODMAN_TAGS"`,
          `else`,
          `  printf "PODMAN_IMAGE_OK=0\\n"`,
          `  printf "PODMAN_IMAGES=\\n"`,
          `fi`,
        ]
      : [
          'printf "NODE_VER=%s\\n" "$(node -v 2>/dev/null | head -n 1 || true)"',
          'printf "PI_VER=%s\\n" "$(pi --version 2>/dev/null | head -n 1 || true)"',
          'printf "GIT_VER=%s\\n" "$(git --version 2>/dev/null | head -n 1 || true)"',
          'printf "UV_VER=%s\\n" "$(uv --version 2>/dev/null | head -n 1 || true)"',
        ];

  const reverseProbe = [
    `HUB_URL=${quotedUrl}`,
    'HUB_BODY=""',
    'HUB_RC=1',
    'if command -v curl >/dev/null 2>&1; then',
    '  HUB_BODY=$(curl -fsS --max-time 5 "$HUB_URL" 2>/dev/null) && HUB_RC=0 || HUB_RC=$?',
    'elif command -v wget >/dev/null 2>&1; then',
    '  HUB_BODY=$(wget -qO- -T 5 "$HUB_URL" 2>/dev/null) && HUB_RC=0 || HUB_RC=$?',
    'elif command -v python3 >/dev/null 2>&1; then',
    '  HUB_BODY=$(python3 -c "import sys,urllib.request;print(urllib.request.urlopen(sys.argv[1],timeout=5).read().decode())" "$HUB_URL" 2>/dev/null) && HUB_RC=0 || HUB_RC=$?',
    'elif command -v node >/dev/null 2>&1; then',
    '  HUB_BODY=$(node -e "fetch(process.argv[1],{signal:AbortSignal.timeout(5000)}).then(r=>r.ok?r.text():Promise.reject(r.status)).then(t=>process.stdout.write(t)).catch(()=>process.exit(1))" "$HUB_URL" 2>/dev/null) && HUB_RC=0 || HUB_RC=$?',
    'else',
    '  HUB_RC=127',
    'fi',
    'HUB_ONE_LINE=$(printf "%s" "$HUB_BODY" | tr "\\r\\n" "  " | cut -c1-1024)',
    'printf "HUB_RC=%s\\n" "$HUB_RC"',
    'printf "HUB_BODY=%s\\n" "$HUB_ONE_LINE"',
  ];

  return ['printf "SSH_OK=1\\n"', ...backendLines, ...reverseProbe].join("\n");
}

function parseProbeKeyValues(stdout: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    map.set(key, val);
  }
  return map;
}

/**
 * Run bidirectional prerequisite checks against a remote machine over SSH `-F /dev/null`:
 * 1. Validates `hubProbeUrl` is non-loopback (fails immediately if `pi_ws_bind` is `127.0.0.1` / `::1`).
 * 2. Host -> Remote: verifies SSH reachability and backend tools (`podman` or `node`/`pi`/`git`/`uv`).
 * 3. Remote -> Host: verifies the remote machine can reach `hubProbeUrl` (`/api/health` on `pi-ws-server`).
 */
export async function probeRemoteMachine(
  machine: RemoteMachineRecord,
  hubProbeUrl: string,
  deps: ProbeRemoteMachineDeps = {},
): Promise<RemoteMachineProbeResult> {
  const startedAt = Date.now();
  const logger = deps.logger;
  const minPiVersion = deps.minPiVersion ?? REMOTE_MIN_PI_VERSION;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_REMOTE_PROBE_TIMEOUT_MS;
  const execFn =
    deps.execFile ??
    ((file: string, args: readonly string[], opts?: { timeout?: number; maxBuffer?: number; encoding?: BufferEncoding }) =>
      execFileAsync(file, [...args], {
        timeout: opts?.timeout ?? timeoutMs,
        maxBuffer: opts?.maxBuffer ?? 256 * 1024,
        encoding: "utf8",
      }));

  const errors: string[] = [];
  const versions: RemoteMachineProbeVersions = {};
  let resolvedTarget: TargetPeerImage | null = null;
  let podmanImage: string | undefined;

  if (machine.backend === "podman") {
    if (deps.podmanImage !== undefined) {
      const check = validateExplicitRemotePodmanImage(deps.podmanImage);
      if (!check.ok) {
        logger?.warn?.("remote_machine_probe_invalid_podman_image", {
          alias: machine.alias,
          podmanImage: deps.podmanImage,
          error: check.error,
        });
        return {
          ok: false,
          alias: machine.alias,
          backend: machine.backend,
          sshOk: false,
          backendOk: false,
          reverseHubOk: false,
          hubProbeUrl,
          versions,
          targetImage: null,
          imagePresent: false,
          remoteImages: [],
          errors: [check.error],
          latencyMs: Date.now() - startedAt,
        };
      }
      podmanImage = check.value;
    } else {
      try {
        resolvedTarget = await (deps.resolveTargetImage
          ? deps.resolveTargetImage()
          : resolveTargetPeerImageAsync({
              ...(deps.baseImage ? { baseImage: deps.baseImage } : {}),
              ...(deps.piVersion ? { piVersion: deps.piVersion } : {}),
              minVersion: minPiVersion,
              ...(deps.packageRoot ? { packageRoot: deps.packageRoot } : {}),
            }));
        podmanImage = resolvedTarget.tag;
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        logger?.warn?.("remote_machine_probe_target_image_resolve_failed", {
          alias: machine.alias,
          error: msg,
        });
        return {
          ok: false,
          alias: machine.alias,
          backend: machine.backend,
          sshOk: false,
          backendOk: false,
          reverseHubOk: false,
          hubProbeUrl,
          versions,
          targetImage: null,
          imagePresent: false,
          remoteImages: [],
          errors: [`Failed to resolve target Podman peer image tag: ${msg}`],
          latencyMs: Date.now() - startedAt,
        };
      }
    }
  }

  // Fast fail when hubProbeUrl is missing, malformed, or loopback.
  let parsedProbeUrl: URL | null = null;
  try {
    parsedProbeUrl = new URL(hubProbeUrl);
  } catch {
    parsedProbeUrl = null;
  }
  if (!parsedProbeUrl || (parsedProbeUrl.protocol !== "http:" && parsedProbeUrl.protocol !== "https:")) {
    errors.push(
      `Invalid hub probe URL "${hubProbeUrl}". Ensure pi-ws-server is running with a non-loopback pi_ws_bind.`,
    );
    return {
      ok: false,
      alias: machine.alias,
      backend: machine.backend,
      sshOk: false,
      backendOk: false,
      reverseHubOk: false,
      hubProbeUrl,
      versions,
      ...(machine.backend === "podman" ? { targetImage: podmanImage ?? null, imagePresent: false, remoteImages: [] } : {}),
      errors,
      latencyMs: Date.now() - startedAt,
    };
  }
  const probeHost = parsedProbeUrl.hostname.replace(/^\[|\]$/g, "");
  if (isLoopbackBindAddress(probeHost)) {
    errors.push(
      `Hub probe URL "${hubProbeUrl}" resolves to loopback (${probeHost}); remote machines cannot reach it. Set global pi_ws_bind to a LAN/Tailscale IP or 0.0.0.0 and restart pi-ws-server.`,
    );
    return {
      ok: false,
      alias: machine.alias,
      backend: machine.backend,
      sshOk: false,
      backendOk: false,
      reverseHubOk: false,
      hubProbeUrl,
      versions,
      ...(machine.backend === "podman" ? { targetImage: podmanImage ?? null, imagePresent: false, remoteImages: [] } : {}),
      errors,
      latencyMs: Date.now() - startedAt,
    };
  }

  const sshArgs = [
    ...buildSshBaseArgs(machine),
    formatSshDestination(machine),
    buildRemoteProbeScript(machine.backend, hubProbeUrl, podmanImage),
  ];

  let stdout = "";
  try {
    const res = await execFn("ssh", sshArgs, { timeout: timeoutMs, maxBuffer: 256 * 1024, encoding: "utf8" });
    stdout = res.stdout ?? "";
  } catch (err: any) {
    const stderr = typeof err?.stderr === "string" ? err.stderr.trim() : "";
    const detail = stderr || (err instanceof Error ? err.message : String(err));
    errors.push(
      `SSH connection to "${machine.alias}" (${formatSshDestination(machine)}:${machine.port}) failed: ${detail.slice(0, 300)}`,
    );
    logger?.warn?.("remote_machine_probe_ssh_failed", {
      alias: machine.alias,
      host: machine.host,
      port: machine.port,
      error: detail.slice(0, 200),
    });
    return {
      ok: false,
      alias: machine.alias,
      backend: machine.backend,
      sshOk: false,
      backendOk: false,
      reverseHubOk: false,
      hubProbeUrl,
      versions,
      ...(machine.backend === "podman" ? { targetImage: podmanImage ?? null, imagePresent: false, remoteImages: [] } : {}),
      errors,
      latencyMs: Date.now() - startedAt,
    };
  }

  const kv = parseProbeKeyValues(stdout);
  const sshOk = kv.get("SSH_OK") === "1";
  if (!sshOk) {
    errors.push(`SSH probe to "${machine.alias}" returned unexpected output (missing SSH_OK marker).`);
  }

  let backendOk = true;
  let imagePresent: boolean | undefined;
  let remoteImages: string[] | undefined;
  if (machine.backend === "podman") {
    const podmanVer = kv.get("PODMAN_VER") || null;
    versions.podman = podmanVer;
    const rawTags = kv.get("PODMAN_IMAGES") || "";
    remoteImages = parsePeerImageLines(rawTags.replace(/,/g, "\n"));
    if (!podmanVer) {
      backendOk = false;
      imagePresent = false;
      errors.push(`Remote machine "${machine.alias}" (podman backend): "podman" was not found on PATH.`);
    } else if (kv.get("PODMAN_IMAGE_OK") !== "1") {
      backendOk = false;
      imagePresent = false;
      const existingNote =
        remoteImages.length > 0 ? ` (found remote tag(s): ${remoteImages.join(", ")})` : "";
      const piVersionArg = resolvedTarget?.piVersion ?? minPiVersion;
      errors.push(
        `Remote machine "${machine.alias}" (podman backend): required image "${podmanImage}" was not found${existingNote}. ` +
          `It will be auto-synced on spawn or via machines.sync_image / /coms-machines ` +
          `(manual fallback: \`podman build -t ${podmanImage} -f Containerfile.peer --build-arg PI_VERSION=${piVersionArg} .\`).`,
      );
    } else {
      imagePresent = true;
    }
  } else {
    const nodeVer = kv.get("NODE_VER") || null;
    const piVerRaw = kv.get("PI_VER") || null;
    const gitVer = kv.get("GIT_VER") || null;
    const uvVer = kv.get("UV_VER") || null;
    versions.node = nodeVer;
    versions.pi = piVerRaw;
    versions.git = gitVer;
    versions.uv = uvVer;

    if (!nodeVer) {
      backendOk = false;
      errors.push(`Remote machine "${machine.alias}" (native backend): "node" was not found on PATH.`);
    }
    const piSemver = extractSemverToken(piVerRaw);
    if (!piVerRaw || !piSemver) {
      backendOk = false;
      errors.push(
        `Remote machine "${machine.alias}" (native backend): "pi" (>= ${minPiVersion}) was not found on PATH.`,
      );
    } else if (compareSemverStrings(piSemver, minPiVersion) < 0) {
      backendOk = false;
      errors.push(
        `Remote machine "${machine.alias}" (native backend): installed pi ${piSemver} is below required >= ${minPiVersion}.`,
      );
    }
    if (!gitVer) {
      backendOk = false;
      errors.push(`Remote machine "${machine.alias}" (native backend): "git" was not found on PATH.`);
    }
    if (!uvVer) {
      backendOk = false;
      errors.push(`Remote machine "${machine.alias}" (native backend): "uv" was not found on PATH.`);
    }
  }

  let reverseHubOk = false;
  const hubRc = kv.get("HUB_RC");
  const hubBody = kv.get("HUB_BODY") || "";
  if (hubRc === "0" && hubBody) {
    try {
      const parsed = JSON.parse(hubBody);
      if (parsed && typeof parsed === "object" && parsed.service === "pi-ws-server" && parsed.status === "ok") {
        reverseHubOk = true;
      }
    } catch {
      reverseHubOk = false;
    }
  }
  if (!reverseHubOk) {
    const hint =
      hubRc === "127"
        ? "neither curl, wget, python3, nor node is installed on the remote machine to probe the hub"
        : `remote host could not reach ${hubProbeUrl} (verify pi_ws_bind is non-loopback and firewall/Tailscale allows inbound traffic to the hub port)`;
    errors.push(`Reverse connectivity check (remote "${machine.alias}" -> hub) failed: ${hint}.`);
  }

  const ok = sshOk && backendOk && reverseHubOk;
  logger?.info?.("remote_machine_probe_complete", {
    alias: machine.alias,
    backend: machine.backend,
    ok,
    sshOk,
    backendOk,
    reverseHubOk,
    ...(machine.backend === "podman" ? { targetImage: podmanImage ?? null, imagePresent } : {}),
    latencyMs: Date.now() - startedAt,
  });

  return {
    ok,
    alias: machine.alias,
    backend: machine.backend,
    sshOk,
    backendOk,
    reverseHubOk,
    hubProbeUrl,
    versions,
    ...(machine.backend === "podman"
      ? {
          targetImage: podmanImage ?? null,
          imagePresent: imagePresent ?? false,
          remoteImages: remoteImages ?? [],
        }
      : {}),
    errors,
    latencyMs: Date.now() - startedAt,
  };
}

// ── Remote Podman Image Auto-Sync / Build (#1930) ───────────────────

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

export interface SyncRemotePodmanImageDeps {
  targetImage?: string;
  baseImage?: string;
  piVersion?: string;
  minPiVersion?: string;
  packageRoot?: string;
  skipRemoteCheck?: boolean;
  verifyTimeoutMs?: number;
  remoteBuildTimeoutMs?: number;
  resolveTargetImage?: () => Promise<TargetPeerImage>;
  checkRemoteImageExists?: (
    machine: RemoteMachineRecord,
    tag: string,
  ) => Promise<{ exists: boolean; exitCode: number; stderr: string; command: string }>;
  createBuildContextTar?: (target: TargetPeerImage, packageRoot: string) => Promise<Buffer>;
  runRemoteBuild?: (
    machine: RemoteMachineRecord,
    target: TargetPeerImage,
    tarBuf: Buffer,
  ) => Promise<{ ok: true; command: string } | { ok: false; command: string; exitCode: number | null; stderr: string }>;
  logger?: RemoteMachinesLogger;
}

const DEFAULT_VERIFY_TIMEOUT_MS = 20_000;
const DEFAULT_REMOTE_BUILD_TIMEOUT_MS = 20 * 60_000;

function formatCommandFailure(label: string, command: string, exitCode: number | null, stderr: string): string {
  const codeText = exitCode === null ? "unknown" : String(exitCode);
  const trimmedStderr = stderr.trim();
  const tail = trimmedStderr.length > 1000 ? `…${trimmedStderr.slice(-1000)}` : trimmedStderr;
  const stderrSuffix = tail ? `\nstderr: ${tail}` : "";
  return `${label} failed (exit ${codeText})\ncommand: ${command}${stderrSuffix}`;
}

async function defaultCheckRemoteImageExists(
  machine: RemoteMachineRecord,
  tag: string,
  timeoutMs: number,
): Promise<{ exists: boolean; exitCode: number; stderr: string; command: string }> {
  const remoteCmd = `podman image exists ${shellQuotePosix(tag)}`;
  const sshArgs = [...buildSshBaseArgs(machine), formatSshDestination(machine), remoteCmd];
  const command = `ssh ${sshArgs.map((a) => (/^[A-Za-z0-9._/:=-]+$/.test(a) ? a : shellQuotePosix(a))).join(" ")}`;
  try {
    await execFileAsync("ssh", sshArgs, { timeout: timeoutMs, maxBuffer: 64 * 1024, encoding: "utf8" });
    return { exists: true, exitCode: 0, stderr: "", command };
  } catch (err: any) {
    const exitCode = typeof err?.code === "number" ? err.code : 1;
    const stderr = typeof err?.stderr === "string" ? err.stderr.trim() : (err instanceof Error ? err.message : String(err));
    return { exists: false, exitCode, stderr, command };
  }
}

async function defaultCreateBuildContextTar(target: TargetPeerImage, packageRoot: string): Promise<Buffer> {
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-remote-podman-ctx-"));
  try {
    fs.copyFileSync(target.containerfilePath, path.join(stageDir, "Containerfile.peer"));
    fs.copyFileSync(target.installPyPath, path.join(stageDir, "install.py"));
    if (fs.existsSync(target.installSourcesPath)) {
      fs.copyFileSync(target.installSourcesPath, path.join(stageDir, "install_sources.py"));
    }
    const entrypointPath = path.join(packageRoot, "scripts", "podman-peer-entrypoint.sh");
    if (fs.existsSync(entrypointPath)) {
      fs.mkdirSync(path.join(stageDir, "scripts"), { recursive: true });
      fs.copyFileSync(entrypointPath, path.join(stageDir, "scripts", "podman-peer-entrypoint.sh"));
    }
    const tarRes = await execFileAsync("tar", ["-cf", "-", "-C", stageDir, "."], {
      encoding: "buffer",
      maxBuffer: 16 * 1024 * 1024,
      timeout: 30_000,
    });
    return Buffer.isBuffer(tarRes.stdout) ? tarRes.stdout : Buffer.from(tarRes.stdout);
  } finally {
    try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch {}
  }
}

export function buildRemotePodmanImageBuildScript(target: Pick<TargetPeerImage, "tag" | "baseImage" | "piVersion">): string {
  const quotedTag = shellQuotePosix(target.tag);
  const quotedBase = shellQuotePosix(target.baseImage);
  const quotedPiVer = shellQuotePosix(target.piVersion);
  return [
    "set -eu",
    'BUILD_DIR=$(mktemp -d "${TMPDIR:-/tmp}/pi-peer-build-XXXXXX")',
    `trap 'rm -rf -- "$BUILD_DIR"' EXIT INT TERM`,
    'tar -xf - -C "$BUILD_DIR"',
    'cd "$BUILD_DIR"',
    `podman build --format docker -t ${quotedTag} -f Containerfile.peer --build-arg BASE_IMAGE=${quotedBase} --build-arg PI_VERSION=${quotedPiVer} . </dev/null`,
    `podman image exists ${quotedTag}`,
  ].join("\n");
}

async function defaultRunRemoteBuild(
  machine: RemoteMachineRecord,
  target: TargetPeerImage,
  tarBuf: Buffer,
  timeoutMs: number,
): Promise<{ ok: true; command: string } | { ok: false; command: string; exitCode: number | null; stderr: string }> {
  const remoteScript = buildRemotePodmanImageBuildScript(target);
  const sshArgs = [...buildSshBaseArgs(machine), formatSshDestination(machine), remoteScript];
  const command =
    `ssh ${buildSshBaseArgs(machine).join(" ")} ${formatSshDestination(machine)} ` +
    `'podman build --format docker -t ${target.tag} -f Containerfile.peer --build-arg BASE_IMAGE=${target.baseImage} --build-arg PI_VERSION=${target.piVersion} .'`;
  try {
    const res = await defaultRunSshWithBinaryStdin("ssh", sshArgs, tarBuf, timeoutMs);
    if (res.exitCode !== 0) {
      const detail = (res.stderr || res.stdout || "").trim();
      return { ok: false, command, exitCode: res.exitCode, stderr: detail };
    }
    return { ok: true, command };
  } catch (err: unknown) {
    return {
      ok: false,
      command,
      exitCode: null,
      stderr: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Automatically ensure the content-hashed `localhost/pi-peer:<hash>` Podman image exists on a remote host,
 * matching local Podman peer behavior:
 * 1. Resolves the exact content-hashed `localhost/pi-peer:<hash>` tag (never `:latest`).
 * 2. If `podman image exists <targetTag>` succeeds on the remote host, returns immediately (`already_present`).
 * 3. Otherwise streams only the ~30 KB minimal build context (`Containerfile.peer`, `install.py`,
 *    `install_sources.py`, `scripts/podman-peer-entrypoint.sh`) over SSH into a `mktemp -d` directory
 *    (cleaned up via `trap`) and runs `podman build` natively on the remote host (native CPU arch, cached
 *    on the remote until the content hash changes, zero multi-GB image transfer, zero local Podman dependency).
 *
 * Fails loud with exact command, exit code, and tail stderr on error.
 */
export async function syncRemotePodmanImage(
  machine: RemoteMachineRecord,
  deps: SyncRemotePodmanImageDeps = {},
): Promise<SyncRemotePodmanImageResult> {
  const startedAt = Date.now();
  const logger = deps.logger;

  if (machine.backend !== "podman") {
    return {
      ok: false,
      alias: machine.alias,
      targetImage: null,
      error: `Remote machine "${machine.alias}" uses backend "${machine.backend}", not "podman".`,
      durationMs: Date.now() - startedAt,
    };
  }

  const minPiVersion = deps.minPiVersion ?? REMOTE_MIN_PI_VERSION;
  const packageRoot = deps.packageRoot ?? resolvePackageRoot();
  let explicitTag: string | undefined;
  if (deps.targetImage !== undefined) {
    const check = validateExplicitRemotePodmanImage(deps.targetImage);
    if (!check.ok) {
      return {
        ok: false,
        alias: machine.alias,
        targetImage: null,
        error: check.error,
        durationMs: Date.now() - startedAt,
      };
    }
    explicitTag = check.value;
  }

  let resolvedTarget: TargetPeerImage | null = null;
  const ensureTargetMetadata = async (): Promise<TargetPeerImage> => {
    if (resolvedTarget) return resolvedTarget;
    resolvedTarget = await (deps.resolveTargetImage
      ? deps.resolveTargetImage()
      : resolveTargetPeerImageAsync({
          ...(deps.baseImage ? { baseImage: deps.baseImage } : {}),
          ...(deps.piVersion ? { piVersion: deps.piVersion } : {}),
          minVersion: minPiVersion,
          packageRoot,
        }));
    if (explicitTag && resolvedTarget.tag !== explicitTag) {
      resolvedTarget = { ...resolvedTarget, tag: explicitTag };
    }
    return resolvedTarget;
  };

  let targetTag: string;
  if (explicitTag) {
    targetTag = explicitTag;
  } else {
    try {
      const t = await ensureTargetMetadata();
      targetTag = t.tag;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logger?.error?.("remote_podman_image_sync_resolve_failed", { alias: machine.alias, error: msg });
      return {
        ok: false,
        alias: machine.alias,
        targetImage: null,
        error: `Failed to resolve target Podman peer image: ${msg}`,
        durationMs: Date.now() - startedAt,
      };
    }
  }

  const verifyTimeoutMs = deps.verifyTimeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;
  const remoteBuildTimeoutMs = deps.remoteBuildTimeoutMs ?? DEFAULT_REMOTE_BUILD_TIMEOUT_MS;

  const checkRemote =
    deps.checkRemoteImageExists ??
    ((m: RemoteMachineRecord, tag: string) => defaultCheckRemoteImageExists(m, tag, verifyTimeoutMs));

  if (!deps.skipRemoteCheck) {
    const preCheck = await checkRemote(machine, targetTag);
    if (preCheck.exists) {
      logger?.info?.("remote_podman_image_sync_already_present", {
        alias: machine.alias,
        targetImage: targetTag,
      });
      return {
        ok: true,
        alias: machine.alias,
        targetImage: targetTag,
        method: "already_present",
        durationMs: Date.now() - startedAt,
      };
    }
  }

  let target: TargetPeerImage;
  try {
    target = await ensureTargetMetadata();
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      alias: machine.alias,
      targetImage: targetTag,
      method: "remote_build",
      error: `Failed to resolve build metadata for remote Podman build of "${targetTag}": ${msg}`,
      durationMs: Date.now() - startedAt,
    };
  }

  logger?.info?.("remote_podman_image_sync_remote_build_start", {
    alias: machine.alias,
    targetImage: target.tag,
    baseImage: target.baseImage,
    piVersion: target.piVersion,
  });

  let tarBuf: Buffer;
  try {
    const packTar = deps.createBuildContextTar ?? defaultCreateBuildContextTar;
    tarBuf = await packTar(target, packageRoot);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    logger?.error?.("remote_podman_image_sync_tar_failed", {
      alias: machine.alias,
      targetImage: target.tag,
      error: msg,
    });
    return {
      ok: false,
      alias: machine.alias,
      targetImage: target.tag,
      method: "remote_build",
      error: `Failed to pack Podman build context for "${target.tag}": ${msg}`,
      durationMs: Date.now() - startedAt,
    };
  }

  const runBuild =
    deps.runRemoteBuild ??
    ((m: RemoteMachineRecord, t: TargetPeerImage, buf: Buffer) => defaultRunRemoteBuild(m, t, buf, remoteBuildTimeoutMs));
  const buildRes = await runBuild(machine, target, tarBuf);
  if (!buildRes.ok) {
    const error = formatCommandFailure(
      `Remote Podman image build for "${target.tag}" on "${machine.alias}"`,
      buildRes.command,
      buildRes.exitCode,
      buildRes.stderr,
    );
    logger?.error?.("remote_podman_image_sync_remote_build_failed", {
      alias: machine.alias,
      targetImage: target.tag,
      exitCode: buildRes.exitCode,
      error,
    });
    return {
      ok: false,
      alias: machine.alias,
      targetImage: target.tag,
      method: "remote_build",
      command: buildRes.command,
      exitCode: buildRes.exitCode,
      stderr: buildRes.stderr,
      error,
      durationMs: Date.now() - startedAt,
    };
  }

  const durationMs = Date.now() - startedAt;
  logger?.info?.("remote_podman_image_sync_complete", {
    alias: machine.alias,
    targetImage: target.tag,
    method: "remote_build",
    durationMs,
  });
  return {
    ok: true,
    alias: machine.alias,
    targetImage: target.tag,
    method: "remote_build",
    durationMs,
  };
}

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

function isExcludedBundleFileName(name: string): boolean {
  if (BUNDLE_EXCLUDED_FILE_RE.test(name)) return true;
  const ext = path.extname(name).toLowerCase();
  if (ext && BUNDLE_EXCLUDED_EXTENSIONS.has(ext)) return true;
  return false;
}

/**
 * Collect ONLY platform-safe configuration files for syncing to a remote machine:
 * - `settings.json`, `pi-config-settings.json`, `auth.json` (`0o600`), `models.json`
 * - `skills/`, `agents/`, `prompts/` (text/config files only)
 * - `~/.gitconfig`, `~/.gitignore`
 *
 * Explicitly EXCLUDES `node_modules`, binaries, `~/.ssh`, `~/.aws`, `.env`, keys/secrets,
 * and symlinks.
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

  const tryAddSingleFile = (sourcePath: string, relPath: string, mode: number): boolean => {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(sourcePath);
    } catch {
      return false;
    }
    if (st.isSymbolicLink()) {
      excluded.push(`${relPath} (symlink)`);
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
  if (!tryAddSingleFile(path.join(resolvedAgentDir, "pi-config-settings.json"), "pi-config-settings.json", 0o644)) {
    // Also check ~/.pi/pi-config-settings.json when agentDir is ~/.pi/agent
    const globalPiSettings = path.join(homeDir, ".pi", "pi-config-settings.json");
    if (path.resolve(globalPiSettings) !== path.resolve(path.join(resolvedAgentDir, "pi-config-settings.json"))) {
      tryAddSingleFile(globalPiSettings, "pi-config-settings.json", 0o644);
    }
  }
  tryAddSingleFile(path.join(resolvedAgentDir, "auth.json"), "auth.json", 0o600);
  tryAddSingleFile(path.join(resolvedAgentDir, "models.json"), "models.json", 0o644);

  // Home git config files
  tryAddSingleFile(path.join(homeDir, ".gitconfig"), "home/.gitconfig", 0o644);
  tryAddSingleFile(path.join(homeDir, ".gitignore"), "home/.gitignore", 0o644);

  // Safe subdirectories under agentDir
  const walkSafeDir = (absDir: string, relPrefix: string): void => {
    let dirEntries: fs.Dirent[];
    try {
      const st = fs.lstatSync(absDir);
      if (st.isSymbolicLink() || !st.isDirectory()) return;
      dirEntries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    dirEntries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of dirEntries) {
      const childAbs = path.join(absDir, entry.name);
      const childRel = `${relPrefix}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        excluded.push(`${childRel} (symlink)`);
        continue;
      }
      if (entry.isDirectory()) {
        if (BUNDLE_EXCLUDED_DIRS.has(entry.name)) {
          excluded.push(`${childRel}/ (excluded dir)`);
          continue;
        }
        walkSafeDir(childAbs, childRel);
        continue;
      }
      if (!entry.isFile()) continue;
      if (isExcludedBundleFileName(entry.name)) {
        excluded.push(`${childRel} (excluded file)`);
        continue;
      }
      tryAddSingleFile(childAbs, childRel, 0o644);
    }
  };

  for (const sub of ["skills", "agents", "prompts"] as const) {
    walkSafeDir(path.join(resolvedAgentDir, sub), sub);
  }

  return { files, excluded, totalBytes };
}
