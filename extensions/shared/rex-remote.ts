/**
 * Rex server transport backend for the Remote Machine Pool (#1928).
 *
 * Pure shared module — zero imports from higher extension layers (`orchestrator`,
 * `coms`, `pidash`, etc.), `@earendil-works/*`, or `typebox`.
 *
 * Design invariants:
 * - **Strict zero silent fallback:** when `"rex"` is selected (globally or per-machine),
 *   NEVER fall back to SSH on any error or missing binary — fail loud with the exact Rex
 *   command, exit code, stderr, missing-end diagnosis, and both-ends install steps.
 * - **Rex-native only:** all Rex operations MUST use ONLY Rex's built-in capabilities
 *   (`session.create`, `session.new_block`, `hosts.put`/`hosts.remove`/`hosts.list`,
 *   `block.method`, `rex wait`, `events`, `idempotency_key`, `float_block`/`detach_block`)
 *   — always check `rex api list`/`api describe` first and never reinvent or work around
 *   what Rex provides natively or pop visible tabs in user Rex sessions.
 * - **Zero secrets in `rex --env` / terminal `options.env`:** Rex persists terminal env values.
 *   Secret values (`PI_WS_TOKEN`, `PI_WS_REMOTE_TOKEN`, `GITHUB_TOKEN`, etc.) are NEVER passed
 *   via `rex --env` or `options.env` — they are transferred via `0o600` temp files (`rex cp`)
 *   and deleted immediately on launch.
 */

import { execFile, spawn, type ChildProcess } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import { isLoopbackBindAddress } from "./lan-host.js";
import { createLogger } from "./logger.js";
import {
  DEFAULT_SSH_PORT,
  REMOTE_MIN_PI_VERSION,
  formatUnsupportedRemoteBackendError,
  parseRemoteWsUrl,
  sanitizeRemoteHostnameToAlias,
  shellQuotePosix,
  validateExplicitRemotePodmanImage,
  validateRemoteMachineAlias,
  type BuildRemoteAttachOptions,
  type ProvisionRemoteHubConfigResult,
  type RemoteMachineProbeResult,
  type RemoteMachineProbeVersions,
  type RemoteMachineRecord,
  type RemoteMachineRexStatus,
  type RemoteMachinesLogger,
  type RexMissingEnd,
  type RexReleaseChannel,
  type RexSyncInstallKind,
  type RexUserAction,
  type SyncRemotePodmanImageResult,
  type SyncRemoteRexResult,
} from "./remote-machines.js";
import {
  parsePeerImageLines,
  resolvePackageRoot,
  resolveTargetPeerImageAsync,
  type TargetPeerImage,
} from "./podman-image-target.js";

const defaultLog = createLogger("rex-remote");

export const REX_INSTALL_DOCS_URL = "https://www.superlogical.com/rex/docs/installation";
export const REX_INSTALLER_URL = "https://pkgs.superlogical.com/rex/install.sh";
export const REX_DEFAULT_BIN = "rex";
export const DEFAULT_REX_TIMEOUT_MS = 20_000;
export const REX_PEERS_SESSION_LABEL = "pi-peers";
export const REX_TERMINAL_SHELL_FLAVOR = "com.superlogical.terminal.shell";
/** Ownership marker stored on local Rex host entries created by `pi-config` so user-owned hosts are never overwritten or deleted. */
export const REX_HOST_MANAGED_BY = "pi-config";

/** Normalize a raw Rex version string (strips leading `rex ` prefix and trims). */
export function normalizeRexVersion(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const firstLine = raw.trim().split(/\r?\n/, 1)[0] ?? "";
  const cleaned = firstLine.trim().replace(/^rex(?:\s+|$)/i, "").trim();
  return cleaned || null;
}

/** Infer the Rex release channel (`"stable" | "preview" | "snapshot"`) from a version string. */
export function inferRexReleaseChannel(version: string | null | undefined): RexReleaseChannel {
  const norm = normalizeRexVersion(version)?.toLowerCase() ?? "";
  if (norm.includes("-preview.")) return "preview";
  if (norm.includes("-snapshot.")) return "snapshot";
  return "stable";
}

export interface ParsedRexVersionOutput {
  version: string | null;
  normalizedVersion: string | null;
  apiRev: number | null;
  supportedApiMin: number | null;
  supportedApiMax: number | null;
}

function parseNonNegativeSafeInt(raw: string | undefined): number | null {
  if (!raw) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/** Parse multi-line `rex version` stdout including optional `api: revision <N> (supports <min> to <max>)`. */
export function parseRexVersionOutput(stdout: string | null | undefined): ParsedRexVersionOutput {
  if (typeof stdout !== "string") {
    return { version: null, normalizedVersion: null, apiRev: null, supportedApiMin: null, supportedApiMax: null };
  }
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) {
    return { version: null, normalizedVersion: null, apiRev: null, supportedApiMin: null, supportedApiMax: null };
  }

  const firstLine = lines[0]!;
  const version = /^api\s*:/i.test(firstLine) ? null : firstLine;
  const normalizedVersion = normalizeRexVersion(version);

  let apiRev: number | null = null;
  let supportedApiMin: number | null = null;
  let supportedApiMax: number | null = null;

  const apiLine = lines.find((line) => /^api\s*:/i.test(line));
  if (apiLine) {
    const revMatch = apiLine.match(/\brevision\s+(-?\d+)\b/i);
    apiRev = parseNonNegativeSafeInt(revMatch?.[1]);

    const rangeMatch = apiLine.match(/\(\s*supports\s+(-?\d+)\s+to\s+(-?\d+)\s*\)/i);
    if (rangeMatch) {
      const min = parseNonNegativeSafeInt(rangeMatch[1]);
      const max = parseNonNegativeSafeInt(rangeMatch[2]);
      if (min !== null && max !== null && min <= max) {
        supportedApiMin = min;
        supportedApiMax = max;
      }
    }
  }

  return { version, normalizedVersion, apiRev, supportedApiMin, supportedApiMax };
}

export type RexApiCompatibility = "compatible" | "local_outdated" | "remote_outdated" | "unknown";

/** Evaluate API revision compatibility between the local hub Rex CLI and a remote Rex server. */
export function evaluateRexApiCompatibility(
  local: Pick<RexLocalProbeResult, "supportedApiMin" | "supportedApiMax">,
  remoteApiRev: number | null | undefined,
): RexApiCompatibility {
  if (
    local.supportedApiMin == null ||
    local.supportedApiMax == null ||
    !Number.isFinite(local.supportedApiMin) ||
    !Number.isFinite(local.supportedApiMax) ||
    local.supportedApiMin > local.supportedApiMax ||
    remoteApiRev == null ||
    !Number.isFinite(remoteApiRev)
  ) {
    return "unknown";
  }
  if (remoteApiRev > local.supportedApiMax) return "local_outdated";
  if (remoteApiRev < local.supportedApiMin) return "remote_outdated";
  return "compatible";
}

function buildLocalOutdatedUserAction(opts: {
  target: string;
  alias?: string;
  localVersion: string | null;
  localSupportedApiMin: number;
  localSupportedApiMax: number;
  remoteVersion: string | null;
  remoteApiRev: number;
  channel: RexReleaseChannel;
  context: "probe" | "sync_upstream_ahead";
}): RexUserAction {
  const upgradeChannel = opts.channel;
  const hostLabel = opts.alias ? `${opts.alias} (${opts.target})` : opts.target;
  const localVerLabel = opts.localVersion ?? "unknown";
  const remoteVerLabel = opts.remoteVersion ?? "newer version";
  const localUpgradeCmd = `TMP=$(mktemp /tmp/rex-install.XXXXXX.sh) && curl -fsSL ${REX_INSTALLER_URL} -o "$TMP" && sh "$TMP" --channel ${upgradeChannel}; rm -f -- "$TMP"`;
  const verifyCmd = `rex version && rex -S ${opts.target} whoami --json`;
  const summary =
    opts.context === "sync_upstream_ahead"
      ? `Upgraded remote Rex on ${hostLabel} to ${remoteVerLabel} (API revision ${opts.remoteApiRev}), which is newer than the local hub Rex ${localVerLabel} (supports API ${opts.localSupportedApiMin}..${opts.localSupportedApiMax}). Skipped remote restart so the running remote server stays reachable; upgrade Rex on the local hub host first.`
      : `Local hub Rex ${localVerLabel} supports API revisions ${opts.localSupportedApiMin}..${opts.localSupportedApiMax}, while remote ${hostLabel} runs Rex ${remoteVerLabel} (API revision ${opts.remoteApiRev}). Upgrade Rex on the local hub host to restore compatibility.`;
  return {
    title: `Local hub Rex is outdated (supports API ${opts.localSupportedApiMin}..${opts.localSupportedApiMax}, remote requires ${opts.remoteApiRev})`,
    reason: "local_outdated",
    summary,
    steps: [
      `Upgrade Rex on the local hub host (${upgradeChannel} channel): ${localUpgradeCmd}`,
      `Restart the local Rex server if one is running (e.g. systemctl --user restart rex.service or rex server stop && rex server start).`,
      `Verify both ends are compatible: ${verifyCmd}`,
    ],
    command: localUpgradeCmd,
  };
}

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SAFE_BLOCK_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export interface RexExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** True when the `rex` binary itself could not be spawned (e.g. ENOENT). */
  notFound?: boolean;
}

export type RexRunner = (
  bin: string,
  args: readonly string[],
  opts?: {
    stdin?: string | Buffer;
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
    maxBuffer?: number;
    signal?: AbortSignal;
  },
) => Promise<RexExecResult>;

export interface RexDeps {
  rexBin?: string;
  runRex?: RexRunner;
  timeoutMs?: number;
  /** Ends a running `rex wait` early. The remote script is then stopped and its block closed. */
  signal?: AbortSignal;
  logger?: RemoteMachinesLogger;
  env?: NodeJS.ProcessEnv;
  /**
   * When true, query local `rex api call hosts.list` to resolve synced native Rex host labels.
   * When false, always address remote servers via `formatRexSshTarget(machine)`.
   * When omitted, automatically resolves via local Rex host registry in production (`defaultRunRex`)
   * or whenever `syncRexHostEntry` / `resolveRexServerTarget` has populated the target cache.
   */
  useHostRegistry?: boolean;
}

export interface RexHostEntry {
  id?: string;
  label: string;
  endpoints: string[];
  host_id?: string;
  source?: string;
  added_from?: string;
  managed_by?: string;
  from?: string;
  held?: boolean;
  icon?: string;
  updated_at?: string;
  [key: string]: unknown;
}

export interface ParsedRemoteRexEndpoint {
  raw: string;
  host: string;
  port: number;
  user: string;
  hasExplicitUser: boolean;
  hasExplicitPort: boolean;
}

export interface DiscoveredRexRemoteHost {
  label: string;
  /** Lowercase pi-config alias derived from `label`. */
  alias: string;
  id: string | null;
  hostId: string | null;
  host: string;
  port: number;
  user: string;
  hasExplicitUser: boolean;
  endpoints: string[];
  source: string | null;
  managedBy: string | null;
  addedFrom: string | null;
  from: string | null;
  piConfigManaged: boolean;
}

export type DiscoverRemoteRexHostsResult =
  | {
      ok: true;
      hosts: DiscoveredRexRemoteHost[];
      command: string;
      usedFallback: boolean;
      localHostId: string | null;
    }
  | {
      ok: false;
      hosts: [];
      command: string;
      exitCode: number;
      stderr: string;
      error: string;
      isolated?: boolean;
    };

export interface AnnotatedRexRemoteHost {
  label: string;
  alias: string;
  id: string | null;
  hostId: string | null;
  host: string;
  port: number;
  user: string;
  endpoints: string[];
  source: string | null;
  managedBy: string | null;
  addedFrom: string | null;
  from: string | null;
  alreadyConfigured: boolean;
  matchedAlias: string | null;
  importable: boolean;
  reason: string | null;
}

export type ListRexHostsResult =
  | { ok: true; hosts: RexHostEntry[]; hash: string | null; command: string }
  | { ok: false; hosts: []; command: string; exitCode: number; stderr: string; error: string };

export type SyncRexHostResult =
  | { ok: true; host: RexHostEntry; hash: string | null; created: boolean; renamedInPlace: boolean; command: string }
  | { ok: false; command: string; exitCode: number; stderr: string; error: string };

export type RemoveRexHostResult =
  | { ok: true; removed: boolean; alias: string; id?: string; hash: string | null; command: string }
  | { ok: false; removed: false; alias: string; command: string; exitCode: number; stderr: string; error: string };

export type EnsureRexPeersSessionResult =
  | { ok: true; sessionId: string; created: boolean; target: string; command: string }
  | { ok: false; target: string; command: string; exitCode: number; stderr: string; error: string };

export interface RexNewBlockPayload {
  session_id: string;
  flavor: typeof REX_TERMINAL_SHELL_FLAVOR;
  label?: string;
  idempotency_key?: string;
  options: {
    command: string[];
    shell?: string;
    cwd?: string;
    exit: { on_completion: boolean };
  };
}

export interface RexLocalProbeResult {
  ok: boolean;
  version: string | null;
  apiRev: number | null;
  supportedApiMin: number | null;
  supportedApiMax: number | null;
  command: string;
  exitCode: number;
  stderr: string;
  notFound: boolean;
}

export interface RexRemoteProbeResult {
  ok: boolean;
  target: string;
  version: string | null;
  apiRev: number | null;
  serverId: string | null;
  hostId: string | null;
  command: string;
  exitCode: number;
  stderr: string;
  notFound: boolean;
}

export interface RexBothEndsProbeResult extends RemoteMachineRexStatus {
  command: string;
  exitCode: number;
  stderr: string;
}

export interface RexRunOptions {
  keepOpen?: boolean;
  wait?: boolean;
  focus?: boolean;
  label?: string;
  cwd?: string;
  shell?: string;
  /** Optional Rex idempotency key (up to 128 bytes) for retry-safe `session.new_block`. */
  idempotencyKey?: string;
  /** Optional explicit Rex session ID (defaults to `ensureRexPeersSession`). */
  sessionId?: string;
  extraFlags?: readonly string[];
  timeoutMs?: number;
}

export type RexRunResult =
  | {
      ok: true;
      blockId: string;
      sessionId: string | null;
      windowId: string | null;
      raw: Record<string, unknown>;
      command: string;
      exitCode: number;
    }
  | {
      ok: false;
      blockId?: string;
      sessionId?: string | null;
      command: string;
      exitCode: number;
      stderr: string;
      error: string;
    };

export type RexCaptureResult =
  | { ok: true; text: string; lines: string[]; command: string }
  | { ok: false; command: string; exitCode: number; stderr: string; error: string };

export interface RexProcessStatus {
  ok: true;
  running: boolean;
  lastExit: number | null;
  pid: number | null;
  raw: Record<string, unknown>;
  command: string;
}

export interface RexProcessStatusError {
  ok: false;
  command: string;
  exitCode: number;
  stderr: string;
  error: string;
}

export interface RexCloseResult {
  ok: boolean;
  ctrlCSent: boolean;
  command: string;
  exitCode: number;
  stderr: string;
  error?: string;
}

export interface RexForwardHandle {
  sharedUrl: string;
  host: string;
  port: number;
  wsPeerUrl: string;
  probeUrl: string;
  /** Container-reachable URL via `host.containers.internal:<port>` when sharing for Podman. */
  containerWsPeerUrl: string;
  containerProbeUrl: string;
  command: string;
  close: () => void;
}

export interface RexAttachPlan {
  mode: "rex_split" | "rex_window" | "rex_remote";
  inRex: boolean;
  rexBlock: string | null;
  command: string;
  args: string[];
  rexRemoteCommand: string;
}

// ── Target & Command Formatting ─────────────────────────────────────

function formatArgForDisplay(arg: string): string {
  return /^[A-Za-z0-9._/:=@-]+$/.test(arg) ? arg : shellQuotePosix(arg);
}

/** Format a safe human-readable Rex command line (for diagnostics/error reporting). */
export function formatRexCommand(bin: string, args: readonly string[]): string {
  return [bin, ...args.map(formatArgForDisplay)].join(" ");
}

/** Format a machine's SSH endpoint for `rex -S ssh://...` and `rex server install ssh://...`. */
export function formatRexSshTarget(
  machine: Pick<RemoteMachineRecord, "user" | "host" | "port">,
): string {
  const user = machine.user.trim();
  const rawHost = machine.host.trim();
  if (!user || CONTROL_CHAR_RE.test(user) || /\s/.test(user)) {
    throw new Error(`Invalid SSH user for Rex target: "${machine.user}"`);
  }
  if (!rawHost || CONTROL_CHAR_RE.test(rawHost) || /\s/.test(rawHost)) {
    throw new Error(`Invalid SSH host for Rex target: "${machine.host}"`);
  }
  const stripped = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  const formattedHost = stripped.includes(":") ? `[${stripped}]` : stripped;
  const port = Number.isInteger(machine.port) && machine.port > 0 ? machine.port : DEFAULT_SSH_PORT;
  return port === DEFAULT_SSH_PORT
    ? `ssh://${user}@${formattedHost}`
    : `ssh://${user}@${formattedHost}:${port}`;
}

/** Format the remote `rex server install ssh://<target>` command. */
export function formatRexInstallCommand(target?: string | null): string {
  const trimmed = typeof target === "string" ? target.trim() : "";
  if (!trimmed) return "rex server install ssh://<target>";
  return `rex server install ${trimmed.startsWith("ssh://") ? trimmed : `ssh://${trimmed}`}`;
}

/** Classify which end(s) of a both-ends Rex probe are missing. */
export function classifyRexMissingEnds(localOk: boolean, remoteOk: boolean | null): RexMissingEnd {
  if (localOk && remoteOk === true) return "none";
  if (localOk && remoteOk !== true) return "remote";
  if (!localOk && remoteOk === false) return "both";
  return "local";
}

const SSH_UNREACHABLE_RE =
  /timed?[\s-]*out|ETIMEDOUT|connect to host \S+ port \d+|could not resolve hostname|no route to host|host is down|network is unreachable/i;
/** The machine answered, but SSH did not let us in. */
const SSH_LOGIN_RE = /host key verification failed|permission denied \([^)]*(?:publickey|password|keyboard-interactive|gssapi)/i;

/** True when a failed Rex call never got to the machine, so it says nothing about Rex being installed there. */
function isMachineUnreachable(res: { exitCode: number; stderr: string }): boolean {
  return res.exitCode === 124 || SSH_UNREACHABLE_RE.test(res.stderr) || SSH_LOGIN_RE.test(res.stderr);
}

function formatMachineUnreachableMessage(target: string, res: { command: string; exitCode: number; stderr: string }): string {
  const isLoginFailure = SSH_LOGIN_RE.test(res.stderr);
  return [
    `${isLoginFailure ? "SSH login failed on" : "Could not reach"} the machine at ${target} (exit ${res.exitCode}).`,
    `Command: ${res.command}`,
    ...(res.stderr.trim() ? [`Stderr: ${res.stderr.trim().slice(0, 600)}`] : []),
    isLoginFailure
      ? "Check the SSH key, the user and the known host key of the machine, then try again."
      : "Check that the machine is on and that SSH to it works, then try again.",
  ].join("\n");
}

/**
 * Format a loud, actionable Rex failure message with the exact command, exit code and stderr.
 * The missing-end diagnosis and install steps are only added when `missing` says Rex is missing.
 */
export function formatRexFailureMessage(opts: {
  action: string;
  target?: string | null;
  command: string;
  exitCode: number;
  stderr: string;
  missing?: RexMissingEnd;
}): string {
  const remoteInstallCmd = formatRexInstallCommand(opts.target);
  const trimmedStderr = opts.stderr.trim();
  const missingLine =
    opts.missing === "both"
      ? "Missing on BOTH ends: `rex server` is unavailable on the local hub and on the remote machine."
      : opts.missing === "local"
        ? "Missing on LOCAL hub: `rex server` (`rex` binary) was not found or failed to run."
        : opts.missing === "remote"
          ? `Missing or unreachable on REMOTE machine (${opts.target ?? "target"}): \`rex server\` is not installed or not reachable.`
          : null;

  const lines = [
    `Rex ${opts.action} failed (exit ${opts.exitCode}).`,
    `Command: ${opts.command}`,
    ...(trimmedStderr ? [`Stderr: ${trimmedStderr.slice(0, 600)}`] : []),
    ...(missingLine ? [missingLine] : []),
    ...(missingLine
      ? [
          `\`rex server\` is required on BOTH ends for remote machines (installing \`rex server\` brings the \`rex\` CLI):`,
          `  - Local hub \`rex server\`: ${REX_INSTALL_DOCS_URL}`,
          `  - Remote \`rex server\`: ${remoteInstallCmd}`,
        ]
      : []),
  ];
  return lines.join("\n");
}

const REX_BLOCK_NOT_FOUND_RE = /block\s+target\s+["']?[^"'\s]+["']?\s+not\s+found|block\s+not\s+found/i;

/** Return true when a Rex error string indicates the target block no longer exists. */
export function isRexBlockNotFoundError(error: string | null | undefined): boolean {
  if (typeof error !== "string" || !error.trim()) return false;
  return REX_BLOCK_NOT_FOUND_RE.test(error);
}

/**
 * Condense a verbose Rex CLI error (e.g. `formatRexFailureMessage` output with `Command:` / `Stderr:`
 * and install instructions) into a single human-readable summary suitable for TUI detail rows.
 */
export function summarizeRexPeerError(error: string | null | undefined): string {
  if (typeof error !== "string") return "";
  const trimmed = error.trim();
  if (!trimmed) return "";
  if (isRexBlockNotFoundError(trimmed)) {
    return "Rex block exited or not found";
  }
  if (/timed?\s*out|ETIMEDOUT/i.test(trimmed)) {
    return "Rex inspection timed out";
  }
  if (/Missing on BOTH|Missing on LOCAL|Missing or unreachable on REMOTE/i.test(trimmed)) {
    return "Rex server missing or unreachable";
  }
  if (/permission denied\s*\([^)]*(?:publickey|password|keyboard-interactive|gssapi)|ssh[^.\n]*permission denied|publickey|authentication failed/i.test(trimmed)) {
    return "SSH/Rex unreachable (authentication failed)";
  }
  if (/connection refused/i.test(trimmed)) {
    return "SSH/Rex unreachable (connection refused)";
  }
  if (/no route to host|could not resolve hostname|host is down|network is unreachable|connection closed|broken pipe/i.test(trimmed)) {
    return "SSH/Rex unreachable (host not reachable)";
  }
  const stderrMatch = trimmed.match(/Stderr:\s*([^\n]+)/i);
  if (stderrMatch?.[1]) {
    const cleaned = stderrMatch[1].replace(/^Error:\s*/i, "").replace(/\s+/g, " ").trim();
    if (cleaned) return cleaned.slice(0, 140);
  }
  const firstLine = (trimmed.split(/\r?\n/, 1)[0] ?? trimmed).replace(/\s+/g, " ").trim();
  return firstLine.slice(0, 140);
}

// ── Security Guard: Zero Secrets in `rex --env` ─────────────────────

/**
 * Enforce that no `--env` / `-e` flags are passed to `rex run` / `rex new` / `rex split` / `rex window new`.
 * Rex saves `--env` values inside terminal metadata; secrets MUST use `0o600` file provisioning instead.
 */
export function assertNoRexSecretEnvFlags(args: readonly string[]): void {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (arg === "--env" || arg.startsWith("--env=") || arg === "-e") {
      throw new Error(
        'Refusing to pass "--env" to Rex: Rex persists terminal env vars (not safe for secrets). Provision env/tokens via 0o600 file transfer instead.',
      );
    }
  }
}

function validateBlockId(blockId: string): string {
  const trimmed = typeof blockId === "string" ? blockId.trim() : "";
  if (!trimmed || !SAFE_BLOCK_ID_RE.test(trimmed)) {
    throw new Error(`Invalid Rex block ID: "${blockId}"`);
  }
  return trimmed;
}

// ── Per-Machine Identity File Shim for Rex (`ssh://` uses system `ssh` on PATH) ──

function resolveSystemSshPath(env: NodeJS.ProcessEnv): string {
  const pathVal = env.PATH ?? process.env.PATH ?? "/usr/bin:/bin";
  for (const dir of pathVal.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, "ssh");
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      /* try next */
    }
  }
  return "/usr/bin/ssh";
}

/**
 * Create an ephemeral `0o700` PATH shim dir containing an `ssh` wrapper that passes
 * `-i <identityFile>` to the real system `ssh` so Rex's `ssh://` transport honors
 * configured per-machine `identityFile` without modifying ambient `~/.ssh/config`.
 */
export function createRexIdentityFileEnv(
  machine: Pick<RemoteMachineRecord, "identityFile">,
  baseEnv?: NodeJS.ProcessEnv,
): { env: NodeJS.ProcessEnv; cleanup: () => void } {
  const effectiveEnv = baseEnv ?? process.env;
  const rawIdentity = typeof machine.identityFile === "string" ? machine.identityFile.trim() : "";
  if (!rawIdentity) {
    return { env: effectiveEnv, cleanup: () => {} };
  }
  if (CONTROL_CHAR_RE.test(rawIdentity) || rawIdentity.startsWith("-")) {
    throw new Error(`Invalid SSH identityFile for Rex target: "${machine.identityFile}"`);
  }
  const realSsh = resolveSystemSshPath(effectiveEnv);
  const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-rex-ssh-id-"));
  try {
    fs.chmodSync(shimDir, 0o700);
  } catch {
    /* best-effort */
  }
  const shimPath = path.join(shimDir, "ssh");
  const script = `#!/bin/sh\nexec ${shellQuotePosix(realSsh)} -i ${shellQuotePosix(rawIdentity)} "$@"\n`;
  fs.writeFileSync(shimPath, script, { mode: 0o700 });
  try {
    fs.chmodSync(shimPath, 0o700);
  } catch {
    /* best-effort */
  }
  const prevPath = effectiveEnv.PATH ?? process.env.PATH ?? "";
  const nextEnv: NodeJS.ProcessEnv = {
    ...effectiveEnv,
    PATH: prevPath ? `${shimDir}${path.delimiter}${prevPath}` : shimDir,
  };
  return {
    env: nextEnv,
    cleanup: () => {
      try {
        fs.rmSync(shimDir, { recursive: true, force: true });
      } catch {
        /* best-effort */
      }
    },
  };
}

async function withRexIdentityFileEnv<T>(
  machine: Pick<RemoteMachineRecord, "identityFile">,
  baseEnv: NodeJS.ProcessEnv | undefined,
  fn: (env: NodeJS.ProcessEnv) => Promise<T>,
): Promise<T> {
  const { env, cleanup } = createRexIdentityFileEnv(machine, baseEnv);
  try {
    return await fn(env);
  } finally {
    cleanup();
  }
}

// ── Scoped Local Proxy for `rex forward share` (Blocks Untrusted Loopback Access) ──

export interface ScopedRexHubProxyHandle {
  port: number;
  close: () => void;
}

function timingSafeBearerMatch(headerVal: string | undefined, expectedToken: string): boolean {
  if (typeof headerVal !== "string") return false;
  const match = /^Bearer\s+(\S+)$/i.exec(headerVal.trim());
  if (!match) return false;
  const candidate = crypto.createHash("sha256").update(match[1]!, "utf8").digest();
  const expected = crypto.createHash("sha256").update(expectedToken, "utf8").digest();
  return crypto.timingSafeEqual(candidate, expected);
}

/**
 * Local loopback-only HTTP/WebSocket guard proxy placed in front of `rex forward share`:
 * - Allows ONLY `GET /api/health` (read-only health probe) and `Upgrade: websocket` on `/ws/peer`
 *   carrying the exact per-peer `Authorization: Bearer <allowedBearerToken>` (constant-time check).
 * - Rejects EVERY other route (`/api/machines`, `/api/tokens`, `/api/sessions`, `/api/reload`,
 *   `/ws/client`, or unauthenticated `/ws/peer`) with HTTP 403 Forbidden so remote hosts reaching
 *   a `--bind '*'` Rex forward can NEVER bypass `pi-ws-server` loopback auth.
 */
export async function createScopedRexHubProxy(opts: {
  targetPort: number;
  allowedBearerToken?: string;
  /** Optional constant-time token verifier (used on loopback hub restart with SHA-256 WsHubTokenStore). */
  verifyBearerToken?: (rawToken: string) => boolean;
  targetHost?: string;
}): Promise<ScopedRexHubProxyHandle> {
  const targetHost = opts.targetHost ?? "127.0.0.1";
  const targetPort = opts.targetPort;
  const allowedToken = typeof opts.allowedBearerToken === "string" ? opts.allowedBearerToken.trim() : "";
  const verifyBearerToken = typeof opts.verifyBearerToken === "function" ? opts.verifyBearerToken : null;
  if (!allowedToken && !verifyBearerToken) {
    throw new Error("createScopedRexHubProxy requires a non-empty allowedBearerToken or verifyBearerToken");
  }

  const isAuthorizedUpgrade = (authHeader: string | undefined): boolean => {
    if (allowedToken && timingSafeBearerMatch(authHeader, allowedToken)) return true;
    if (verifyBearerToken && typeof authHeader === "string") {
      const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
      if (match && match[1] && verifyBearerToken(match[1])) return true;
    }
    return false;
  };

  const hostHeader = `${targetHost.includes(":") ? `[${targetHost}]` : targetHost}:${targetPort}`;
  const sockets = new Set<net.Socket>();
  const server = http.createServer((req, res) => {
    const method = (req.method || "GET").toUpperCase();
    const rawUrl = req.url || "/";
    let pathname = "/";
    try {
      pathname = new URL(rawUrl, "http://127.0.0.1").pathname;
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Invalid request URL" }));
      return;
    }

    if (method !== "GET" || pathname !== "/api/health") {
      defaultLog.warn("rex_forward_proxy_blocked_http", { method, pathname });
      res.writeHead(403, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ error: "Forbidden via Rex peer forward proxy" }));
      return;
    }

    const upstream = http.request(
      {
        hostname: targetHost,
        port: targetPort,
        path: "/api/health",
        method: "GET",
        headers: { Host: hostHeader },
        timeout: 5_000,
      },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, {
          "Content-Type": upRes.headers["content-type"] || "application/json",
          "Cache-Control": "no-store",
        });
        upRes.pipe(res);
      },
    );
    upstream.on("error", () => {
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Upstream hub health check failed" }));
      }
    });
    upstream.end();
  });

  server.on("upgrade", (req, clientSocket: net.Socket, head) => {
    sockets.add(clientSocket);
    clientSocket.on("close", () => sockets.delete(clientSocket));

    let pathname = "/";
    try {
      pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
    } catch {
      clientSocket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      return;
    }

    if (pathname !== "/ws/peer" || !isAuthorizedUpgrade(req.headers.authorization)) {
      defaultLog.warn("rex_forward_proxy_blocked_upgrade", {
        pathname,
        hasAuth: Boolean(req.headers.authorization),
      });
      clientSocket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }

    const upstream = net.connect({ host: targetHost, port: targetPort }, () => {
      sockets.add(upstream);
      upstream.on("close", () => sockets.delete(upstream));
      const headerLines: string[] = [`GET /ws/peer HTTP/1.1`, `Host: ${hostHeader}`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i]!;
        const value = req.rawHeaders[i + 1] ?? "";
        if (name.toLowerCase() === "host") continue;
        headerLines.push(`${name}: ${value}`);
      }
      upstream.write(`${headerLines.join("\r\n")}\r\n\r\n`);
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on("error", () => {
      try {
        clientSocket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
      } catch {
        /* ignore */
      }
    });
    clientSocket.on("error", () => {
      try {
        upstream.destroy();
      } catch {
        /* ignore */
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    server.close();
    throw new Error("Failed to bind scoped Rex hub proxy");
  }

  return {
    port: addr.port,
    close: () => {
      for (const sock of sockets) {
        try {
          sock.destroy();
        } catch {
          /* ignore */
        }
      }
      sockets.clear();
      try {
        server.close();
      } catch {
        /* ignore */
      }
    },
  };
}

// ── Default Subprocess Runner ───────────────────────────────────────

export function defaultRunRex(
  bin: string,
  args: readonly string[],
  opts: NonNullable<Parameters<RexRunner>[2]> = {},
): Promise<RexExecResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_REX_TIMEOUT_MS;
  const maxBytes = opts.maxBuffer ?? 2 * 1024 * 1024;
  return new Promise((resolve) => {
    const child = spawn(bin, [...args], {
      stdio: ["pipe", "pipe", "pipe"],
      env: opts.env ?? process.env,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalStdout = 0;
    let totalStderr = 0;
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill("SIGTERM");
      } catch {
        /* ignore */
      }
      resolve({
        exitCode: 124,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: `Rex command timed out after ${timeoutMs}ms`,
      });
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();

    child.stdout.on("data", (chunk: Buffer) => {
      if (totalStdout < maxBytes) {
        stdoutChunks.push(chunk);
        totalStdout += chunk.length;
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (totalStderr < maxBytes) {
        stderrChunks.push(chunk);
        totalStderr += chunk.length;
      }
    });
    child.on("error", (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const isNotFound = err?.code === "ENOENT";
      resolve({
        exitCode: isNotFound ? 127 : 1,
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
        notFound: isNotFound,
      });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode: code ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
    child.stdin.on("error", () => {
      /* handled via close/error */
    });
    if (opts.stdin !== undefined) {
      child.stdin.end(opts.stdin);
    } else {
      child.stdin.end();
    }
  });
}

// ── Both-Ends Rex Detection ─────────────────────────────────────────

function parseFirstJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    /* fall through to balanced `{ ... }` scanner */
  }
  for (let start = trimmed.indexOf("{"); start !== -1; start = trimmed.indexOf("{", start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < trimmed.length; i++) {
      const ch = trimmed[i]!;
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        depth++;
      } else if (ch === "}") {
        depth--;
        if (depth === 0) {
          try {
            const parsed = JSON.parse(trimmed.slice(start, i + 1));
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              return parsed as Record<string, unknown>;
            }
          } catch {
            /* try next `{` */
          }
          break;
        }
      }
    }
  }
  return null;
}

/**
 * Extract the block ID from `rex run --json` output.
 * Rex 1.0+ returns `block_ids: ["block:..."]`; fall back to scalar `block_id`, `blockId`, `block.id`, or `id`.
 */
export function extractRexBlockId(parsed: Record<string, unknown> | null): string {
  if (!parsed) return "";
  if (Array.isArray(parsed.block_ids)) {
    for (const item of parsed.block_ids) {
      if (typeof item === "string") {
        const trimmed = item.trim();
        if (trimmed) return trimmed;
      }
    }
  }
  const blockObj =
    parsed.block && typeof parsed.block === "object" && !Array.isArray(parsed.block)
      ? (parsed.block as Record<string, unknown>)
      : null;
  return (
    (typeof parsed.block_id === "string" && parsed.block_id.trim()) ||
    (typeof parsed.blockId === "string" && parsed.blockId.trim()) ||
    (typeof blockObj?.id === "string" && blockObj.id.trim()) ||
    (typeof parsed.id === "string" && parsed.id.trim()) ||
    ""
  );
}

/** Probe whether the local `rex` CLI is installed (`rex version`). */
export async function probeLocalRex(deps: RexDeps = {}): Promise<RexLocalProbeResult> {
  const bin = deps.rexBin ?? REX_DEFAULT_BIN;
  const runRex = deps.runRex ?? defaultRunRex;
  const args = ["version"] as const;
  const command = formatRexCommand(bin, args);
  const res = await runRex(bin, args, { timeoutMs: deps.timeoutMs ?? 8_000, env: deps.env });
  const rawOk = res.exitCode === 0 && !res.notFound;
  const parsed = parseRexVersionOutput(res.stdout);
  const firstLine = res.stdout.trim().split(/\r?\n/)[0]?.trim() || null;
  const combinedLower = `${res.stdout}\n${res.stderr}`.toLowerCase();
  const isSuperlogicalRex =
    rawOk &&
    !combinedLower.includes("(r)?ex") &&
    !combinedLower.includes("rexify") &&
    /\brex\b/.test(combinedLower);
  const ok = isSuperlogicalRex;
  const wrongBinary = rawOk && !isSuperlogicalRex;
  const stderr = wrongBinary
    ? `Unrecognized 'rex' binary on PATH (expected Superlogical rex CLI, got: ${firstLine ?? "(empty output)"})`
    : res.stderr.trim();
  const notFound = Boolean(res.notFound) || res.exitCode === 127 || wrongBinary;
  const exitCode = wrongBinary ? 1 : res.exitCode;
  const apiRev = ok ? parsed.apiRev : null;
  const supportedApiMin = ok ? parsed.supportedApiMin : null;
  const supportedApiMax = ok ? parsed.supportedApiMax : null;
  const log = deps.logger ?? defaultLog;
  log.debug?.("rex_local_probe", {
    ok,
    version: parsed.version ?? firstLine,
    apiRev,
    supportedApiMin,
    supportedApiMax,
    exitCode,
    notFound,
    wrongBinary,
  });
  return {
    ok,
    version: ok ? parsed.version : null,
    apiRev,
    supportedApiMin,
    supportedApiMax,
    command,
    exitCode,
    stderr,
    notFound,
  };
}

/** Probe whether the remote machine runs `rex server` (`rex -S <target> whoami --json`). */
export async function probeRemoteRex(
  machine: Pick<RemoteMachineRecord, "user" | "host" | "port" | "identityFile"> & { alias?: string },
  deps: RexDeps = {},
): Promise<RexRemoteProbeResult> {
  const bin = deps.rexBin ?? REX_DEFAULT_BIN;
  const runRex = deps.runRex ?? defaultRunRex;
  const sshTarget = formatRexSshTarget(machine);
  const serverTarget = await resolveTargetForRexOp(machine, deps);
  const args = ["-S", serverTarget, "whoami", "--json"] as const;
  const command = formatRexCommand(bin, args);
  const res = await withRexIdentityFileEnv(machine, deps.env, (env) =>
    runRex(bin, args, { timeoutMs: deps.timeoutMs ?? 12_000, env }),
  );
  const ok = res.exitCode === 0 && !res.notFound;
  const parsed = ok ? parseFirstJsonObject(res.stdout) : null;
  const serverObj =
    parsed?.server && typeof parsed.server === "object" && !Array.isArray(parsed.server)
      ? (parsed.server as Record<string, unknown>)
      : null;
  const version =
    (typeof parsed?.rex_version === "string" && parsed.rex_version.trim()) ||
    (typeof parsed?.version === "string" && parsed.version.trim()) ||
    (typeof serverObj?.rex_version === "string" && serverObj.rex_version.trim()) ||
    (typeof serverObj?.version === "string" && serverObj.version.trim()) ||
    null;
  const rawApiRev =
    parsed?.api_revision ??
    parsed?.apiRevision ??
    parsed?.api_rev ??
    parsed?.apiRev ??
    serverObj?.api_revision ??
    serverObj?.apiRevision ??
    serverObj?.api_rev ??
    serverObj?.apiRev;
  const apiRev = typeof rawApiRev === "number" && Number.isFinite(rawApiRev) ? rawApiRev : null;
  const hostId =
    (typeof parsed?.host_id === "string" && parsed.host_id.trim()) ||
    (typeof serverObj?.host_id === "string" && serverObj.host_id.trim()) ||
    null;
  const serverId =
    (typeof parsed?.instance_id === "string" && parsed.instance_id.trim()) ||
    hostId ||
    (typeof parsed?.server_id === "string" && parsed.server_id.trim()) ||
    (typeof serverObj?.id === "string" && serverObj.id.trim()) ||
    (typeof parsed?.id === "string" && parsed.id.trim()) ||
    null;
  const log = deps.logger ?? defaultLog;
  log.debug?.("rex_remote_probe", { target: serverTarget, sshTarget, ok, version, apiRev, hostId, exitCode: res.exitCode });
  return {
    ok,
    target: sshTarget,
    version,
    apiRev,
    serverId,
    hostId,
    command,
    exitCode: res.exitCode,
    stderr: res.stderr.trim(),
    notFound: Boolean(res.notFound),
  };
}

/**
 * Verify Rex is installed and reachable on BOTH ends:
 * 1. Local hub `rex version`
 * 2. Remote machine `rex -S <target> whoami --json`
 *
 * Never falls back to SSH. Returns structured missing-end diagnosis (`none | local | remote | both`)
 * and an actionable error string on failure.
 */
export async function probeRexBothEnds(
  machine: Pick<RemoteMachineRecord, "user" | "host" | "port" | "identityFile"> & { alias?: string },
  deps: RexDeps & {
    /** Optional override to explicitly know remote status when local CLI is missing (used in tests/diagnostics). */
    checkRemoteWhenLocalMissing?: () => Promise<boolean>;
  } = {},
): Promise<RexBothEndsProbeResult> {
  const target = formatRexSshTarget(machine);
  const local = await probeLocalRex(deps);
  if (local.ok) {
    const remote = await probeRemoteRex(machine, deps);
    if (remote.ok) {
      const localNormalizedVersion = normalizeRexVersion(local.version);
      const remoteNormalizedVersion = normalizeRexVersion(remote.version);
      const channel = inferRexReleaseChannel(localNormalizedVersion);
      const apiCompat = evaluateRexApiCompatibility(local, remote.apiRev);
      const localApiFields = {
        localApiRev: local.apiRev,
        localSupportedApiMin: local.supportedApiMin,
        localSupportedApiMax: local.supportedApiMax,
      };

      if (apiCompat === "compatible") {
        if (localNormalizedVersion && remoteNormalizedVersion && localNormalizedVersion !== remoteNormalizedVersion) {
          (deps.logger ?? defaultLog).debug?.("rex_both_ends_version_diff_api_compatible", {
            target,
            localVersion: localNormalizedVersion,
            remoteVersion: remoteNormalizedVersion,
            localApiRev: local.apiRev,
            localSupportedApiMin: local.supportedApiMin,
            localSupportedApiMax: local.supportedApiMax,
            remoteApiRev: remote.apiRev,
            channel,
          });
        }
        return {
          ok: true,
          target,
          localOk: true,
          remoteOk: true,
          missing: "none",
          localVersion: local.version,
          remoteVersion: remote.version,
          localNormalizedVersion,
          remoteNormalizedVersion,
          versionMismatch: false,
          channel,
          userAction: null,
          apiRev: remote.apiRev,
          ...localApiFields,
          hostId: remote.hostId,
          command: remote.command,
          exitCode: 0,
          stderr: "",
          error: null,
        };
      }

      if (apiCompat === "local_outdated") {
        const remoteChannel = remoteNormalizedVersion ? inferRexReleaseChannel(remoteNormalizedVersion) : channel;
        const userAction = buildLocalOutdatedUserAction({
          target,
          alias: machine.alias,
          localVersion: localNormalizedVersion,
          localSupportedApiMin: local.supportedApiMin!,
          localSupportedApiMax: local.supportedApiMax!,
          remoteVersion: remoteNormalizedVersion,
          remoteApiRev: remote.apiRev!,
          channel: remoteChannel,
          context: "probe",
        });
        const error = [
          `Local hub Rex is outdated for ${target}: local=${localNormalizedVersion ?? "unknown"} (supports API ${local.supportedApiMin}..${local.supportedApiMax}), remote=${remoteNormalizedVersion ?? "unknown"} (API revision ${remote.apiRev}).`,
          `Upgrade Rex on the local hub host (${remoteChannel} channel): ${userAction.command}`,
        ].join("\n");
        (deps.logger ?? defaultLog).warn?.("rex_both_ends_local_outdated", {
          target,
          localVersion: localNormalizedVersion,
          remoteVersion: remoteNormalizedVersion,
          localApiRev: local.apiRev,
          localSupportedApiMin: local.supportedApiMin,
          localSupportedApiMax: local.supportedApiMax,
          remoteApiRev: remote.apiRev,
          channel: remoteChannel,
        });
        return {
          ok: false,
          target,
          localOk: true,
          remoteOk: true,
          missing: "none",
          localVersion: local.version,
          remoteVersion: remote.version,
          localNormalizedVersion,
          remoteNormalizedVersion,
          versionMismatch: true,
          channel: remoteChannel,
          userAction,
          apiRev: remote.apiRev,
          ...localApiFields,
          hostId: remote.hostId,
          command: remote.command,
          exitCode: 0,
          stderr: "",
          error,
        };
      }

      if (apiCompat === "remote_outdated") {
        const installCmd = `rex server install --channel ${channel} ${target}`;
        const userAction: RexUserAction = {
          title: `Rex version mismatch (local ${localNormalizedVersion ?? "unknown"} vs remote ${remoteNormalizedVersion ?? "unknown"})`,
          reason: "version_mismatch",
          summary: `Local hub runs Rex ${localNormalizedVersion ?? "unknown"} (${channel}, supports API ${local.supportedApiMin}..${local.supportedApiMax}) while remote ${target} runs older Rex ${remoteNormalizedVersion ?? "unknown"} (API revision ${remote.apiRev}). Sync or upgrade remote Rex so both ends are compatible.`,
          steps: [
            `Click "Sync Rex" in PiDash (or press u in /coms-machines) to upgrade and restart remote Rex automatically.`,
            `Or run from the local hub: ${installCmd}`,
            `Verify both ends match: rex -S ${target} whoami --json`,
          ],
          command: installCmd,
        };
        const error = [
          `Rex API revision mismatch on ${target}: local=${localNormalizedVersion ?? "unknown"} (${channel}, supports API ${local.supportedApiMin}..${local.supportedApiMax}), remote=${remoteNormalizedVersion ?? "unknown"} (API revision ${remote.apiRev}).`,
          `Run Sync Rex (machines.sync_rex) or upgrade remote Rex: ${installCmd}`,
        ].join("\n");
        (deps.logger ?? defaultLog).warn?.("rex_both_ends_version_mismatch", {
          target,
          localVersion: localNormalizedVersion,
          remoteVersion: remoteNormalizedVersion,
          localApiRev: local.apiRev,
          localSupportedApiMin: local.supportedApiMin,
          localSupportedApiMax: local.supportedApiMax,
          channel,
          apiRev: remote.apiRev,
        });
        return {
          ok: false,
          target,
          localOk: true,
          remoteOk: true,
          missing: "none",
          localVersion: local.version,
          remoteVersion: remote.version,
          localNormalizedVersion,
          remoteNormalizedVersion,
          versionMismatch: true,
          channel,
          userAction,
          apiRev: remote.apiRev,
          ...localApiFields,
          hostId: remote.hostId,
          command: remote.command,
          exitCode: 0,
          stderr: "",
          error,
        };
      }

      const versionMismatch = Boolean(
        localNormalizedVersion &&
          remoteNormalizedVersion &&
          localNormalizedVersion !== remoteNormalizedVersion,
      );
      if (versionMismatch) {
        const installCmd = `rex server install --channel ${channel} ${target}`;
        const userAction: RexUserAction = {
          title: `Rex version mismatch (local ${localNormalizedVersion} vs remote ${remoteNormalizedVersion})`,
          reason: "version_mismatch",
          summary: `Local hub runs Rex ${localNormalizedVersion} (${channel}) while remote ${target} runs Rex ${remoteNormalizedVersion}. Sync or upgrade remote Rex so both ends match.`,
          steps: [
            `Click "Sync Rex" in PiDash (or press u in /coms-machines) to upgrade and restart remote Rex automatically.`,
            `Or run from the local hub: ${installCmd}`,
            `Verify both ends match: rex -S ${target} whoami --json`,
          ],
          command: installCmd,
        };
        const error = [
          `Rex version mismatch on ${target}: local=${localNormalizedVersion} (${channel}), remote=${remoteNormalizedVersion}.`,
          `Run Sync Rex (machines.sync_rex) or upgrade remote Rex: ${installCmd}`,
        ].join("\n");
        (deps.logger ?? defaultLog).warn?.("rex_both_ends_version_mismatch", {
          target,
          localVersion: localNormalizedVersion,
          remoteVersion: remoteNormalizedVersion,
          channel,
          apiRev: remote.apiRev,
        });
        return {
          ok: false,
          target,
          localOk: true,
          remoteOk: true,
          missing: "none",
          localVersion: local.version,
          remoteVersion: remote.version,
          localNormalizedVersion,
          remoteNormalizedVersion,
          versionMismatch: true,
          channel,
          userAction,
          apiRev: remote.apiRev,
          ...localApiFields,
          hostId: remote.hostId,
          command: remote.command,
          exitCode: 0,
          stderr: "",
          error,
        };
      }
      return {
        ok: true,
        target,
        localOk: true,
        remoteOk: true,
        missing: "none",
        localVersion: local.version,
        remoteVersion: remote.version,
        localNormalizedVersion,
        remoteNormalizedVersion,
        versionMismatch: false,
        channel,
        userAction: null,
        apiRev: remote.apiRev,
        ...localApiFields,
        hostId: remote.hostId,
        command: remote.command,
        exitCode: 0,
        stderr: "",
        error: null,
      };
    }
    const unreachable = isMachineUnreachable(remote);
    const missing: RexMissingEnd = unreachable ? "none" : "remote";
    const error = unreachable
      ? formatMachineUnreachableMessage(target, remote)
      : formatRexFailureMessage({
          action: "remote server probe (whoami)",
          target,
          command: remote.command,
          exitCode: remote.exitCode,
          stderr: remote.stderr || "Remote rex server did not respond to whoami --json",
          missing,
        });
    (deps.logger ?? defaultLog).warn?.(unreachable ? "rex_both_ends_unreachable" : "rex_both_ends_remote_missing", {
      target,
      exitCode: remote.exitCode,
      stderr: remote.stderr.slice(0, 200),
    });
    return {
      ok: false,
      target,
      localOk: true,
      remoteOk: false,
      missing,
      localVersion: local.version,
      remoteVersion: null,
      apiRev: null,
      localApiRev: local.apiRev,
      localSupportedApiMin: local.supportedApiMin,
      localSupportedApiMax: local.supportedApiMax,
      command: remote.command,
      exitCode: remote.exitCode,
      stderr: remote.stderr,
      error,
    };
  }

  let remoteOk: boolean | null = null;
  if (deps.checkRemoteWhenLocalMissing) {
    try {
      remoteOk = await deps.checkRemoteWhenLocalMissing();
    } catch {
      remoteOk = false;
    }
  } else if (!local.notFound) {
    // Local binary exists but `rex version` failed; still probe remote to distinguish local-only vs both.
    const remote = await probeRemoteRex(machine, deps);
    remoteOk = remote.ok;
  }

  const missing = classifyRexMissingEnds(false, remoteOk);
  const error = formatRexFailureMessage({
    action: "local CLI probe (version)",
    target,
    command: local.command,
    exitCode: local.exitCode,
    stderr: local.stderr || "rex binary not found on PATH",
    missing,
  });
  (deps.logger ?? defaultLog).warn?.("rex_both_ends_local_missing", {
    target,
    missing,
    exitCode: local.exitCode,
    stderr: local.stderr.slice(0, 200),
  });
  return {
    ok: false,
    target,
    localOk: false,
    remoteOk,
    missing,
    localVersion: null,
    remoteVersion: null,
    apiRev: null,
    localApiRev: null,
    localSupportedApiMin: null,
    localSupportedApiMax: null,
    command: local.command,
    exitCode: local.exitCode,
    stderr: local.stderr,
    error,
  };
}

// ── Native Rex Host Registry Sync (`hosts.list` / `hosts.put` / `hosts.remove`) ──

const REX_HOSTS_CACHE_TTL_MS = 30_000;
const rexHostsByRunner = new WeakMap<
  RexRunner,
  { fetchedAt: number; hosts: RexHostEntry[] }
>();
const syncedRexHostLabelByRunner = new WeakMap<RexRunner, Map<string, { label: string; endpoint: string }>>();

/** Clear cached Rex host registry entries (useful in tests). */
export function clearRexHostsCache(deps?: Pick<RexDeps, "runRex">): void {
  const runner = deps?.runRex ?? defaultRunRex;
  rexHostsByRunner.delete(runner);
  syncedRexHostLabelByRunner.delete(runner);
}

function recordSyncedRexHost(runner: RexRunner, label: string, endpoint: string): void {
  let map = syncedRexHostLabelByRunner.get(runner);
  if (!map) {
    map = new Map();
    syncedRexHostLabelByRunner.set(runner, map);
  }
  map.set(label.toLowerCase(), { label, endpoint });
}

function deleteSyncedRexHost(runner: RexRunner, alias: string): void {
  syncedRexHostLabelByRunner.get(runner)?.delete(alias.trim().toLowerCase());
}

function parseRexHostsArray(raw: unknown): RexHostEntry[] {
  if (!Array.isArray(raw)) return [];
  const hosts: RexHostEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rawObj = item as Record<string, unknown>;
    const nestedHost =
      rawObj.host && typeof rawObj.host === "object" && !Array.isArray(rawObj.host)
        ? (rawObj.host as Record<string, unknown>)
        : null;
    const obj: Record<string, unknown> = nestedHost
      ? {
          ...nestedHost,
          ...(typeof rawObj.from === "string" && rawObj.from.trim() ? { from: rawObj.from.trim() } : {}),
          ...(typeof rawObj.held === "boolean" ? { held: rawObj.held } : {}),
        }
      : rawObj;
    const label = typeof obj.label === "string" ? obj.label.trim() : "";
    const endpoints = Array.isArray(obj.endpoints)
      ? obj.endpoints.filter((e): e is string => typeof e === "string" && e.trim().length > 0)
      : [];
    if (!label) continue;
    hosts.push({ ...obj, label, endpoints });
  }
  return hosts;
}

/** List hosts registered on the local Rex server via `rex api call hosts.list`. */
export async function listRexHosts(deps: RexDeps = {}): Promise<ListRexHostsResult> {
  const bin = deps.rexBin ?? REX_DEFAULT_BIN;
  const runRex = deps.runRex ?? defaultRunRex;
  const args = ["api", "call", "hosts.list"] as const;
  const command = formatRexCommand(bin, args);
  const res = await runRex(bin, args, { timeoutMs: deps.timeoutMs ?? 8_000, env: deps.env });
  if (res.exitCode !== 0 || res.notFound) {
    return {
      ok: false,
      hosts: [],
      command,
      exitCode: res.exitCode,
      stderr: res.stderr.trim(),
      error: formatRexFailureMessage({
        action: "api call hosts.list",
        command,
        exitCode: res.exitCode,
        stderr: res.stderr.trim(),
        missing: res.notFound ? "local" : undefined,
      }),
    };
  }
  const parsed = parseFirstJsonObject(res.stdout);
  if (!parsed) {
    const stderr = `Invalid JSON from rex api call hosts.list: ${res.stdout.trim().slice(0, 200) || "(empty output)"}`;
    return {
      ok: false,
      hosts: [],
      command,
      exitCode: 1,
      stderr,
      error: formatRexFailureMessage({
        action: "api call hosts.list",
        command,
        exitCode: 1,
        stderr,
      }),
    };
  }
  const hosts = parseRexHostsArray(parsed.hosts);
  const hash = typeof parsed.hash === "string" ? parsed.hash : null;
  rexHostsByRunner.set(runRex, { fetchedAt: Date.now(), hosts });
  return { ok: true, hosts, hash, command };
}

/**
 * Idempotently sync a configured remote machine into the local Rex server's native host registry
 * (`rex api call hosts.list` + `hosts.put`). Fail-soft with `log.warn` when the local Rex server
 * is unavailable or lacks a state directory (`not_supported`).
 */
/**
 * Return true when a Rex host registry entry is owned by `pi-config` (`managed_by === "pi-config"`
 * and not declared in a user `init.lua` config file via `source`).
 */
export function isPiConfigManagedRexHost(entry: Pick<RexHostEntry, "source" | "managed_by">): boolean {
  if (typeof entry.source === "string" && entry.source.trim().length > 0) {
    return false;
  }
  return entry.managed_by === REX_HOST_MANAGED_BY;
}

const SAFE_REX_ENDPOINT_HOST_RE = /^[A-Za-z0-9._:\[\]-]{1,253}$/;
const SAFE_REX_ENDPOINT_USER_RE = /^[A-Za-z0-9._-]{1,64}$/;
const URL_SCHEME_RE = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//;

function normalizeRexHostKey(rawHost: string): string {
  const trimmed = rawHost.trim().toLowerCase();
  return trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
}

function defaultRexFallbackUser(): string {
  try {
    const u = os.userInfo().username?.trim();
    if (u && SAFE_REX_ENDPOINT_USER_RE.test(u) && !u.startsWith("-")) return u;
  } catch {
    /* ignore */
  }
  return "root";
}

function isLoopbackOrUnspecifiedHost(rawHost: string): boolean {
  const host = normalizeRexHostKey(rawHost);
  if (!host) return true;
  if (
    host === "localhost" ||
    host === "localhost.localdomain" ||
    host.endsWith(".localhost") ||
    host === "0.0.0.0" ||
    host === "::" ||
    host === "::1" ||
    host === "0:0:0:0:0:0:0:1" ||
    host === "0:0:0:0:0:0:0:0" ||
    host.startsWith("127.") ||
    host.startsWith("::ffff:127.") ||
    host === "::ffff:0.0.0.0"
  ) {
    return true;
  }
  return isLoopbackBindAddress(host);
}

/** Return true when a Rex endpoint targets a local socket, named pipe, or loopback/unspecified address. */
export function isLocalOrNonRemoteRexEndpoint(rawEndpoint: string): boolean {
  return parseRemoteRexEndpoint(rawEndpoint) === null;
}

/**
 * Parse a remote Rex endpoint (`ssh://user@host[:port]`, `user@host[:port]`, or `host[:port]`).
 * Strictly returns `null` for unix sockets, named pipes, loopback/unspecified addresses,
 * unsupported URI schemes, or malformed/unsafe hosts.
 */
export function parseRemoteRexEndpoint(
  rawEndpoint: string,
  fallbackUser?: string,
): ParsedRemoteRexEndpoint | null {
  if (typeof rawEndpoint !== "string") return null;
  const trimmed = rawEndpoint.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || /\s/.test(trimmed)) return null;

  // Reject unix sockets, local paths, and Windows/UNC named pipes.
  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith("unix://") ||
    lower.startsWith("unix:") ||
    lower.startsWith("pipe://") ||
    lower.startsWith("npipe://") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("../") ||
    trimmed.startsWith("~/") ||
    trimmed.startsWith("\\\\") ||
    trimmed.startsWith("//")
  ) {
    return null;
  }

  let rest = trimmed;
  const schemeMatch = URL_SCHEME_RE.exec(rest);
  if (schemeMatch) {
    if (schemeMatch[1]!.toLowerCase() !== "ssh") {
      return null;
    }
    rest = rest.slice(schemeMatch[0].length);
    // Strip optional trailing slash only; reject paths/queries/fragments.
    if (rest.endsWith("/")) rest = rest.slice(0, -1);
    if (!rest || /[/?#]/.test(rest)) return null;
  } else if (/[/?#\\]/.test(rest)) {
    return null;
  }

  let user: string | null = null;
  let hasExplicitUser = false;
  const atIdx = rest.lastIndexOf("@");
  if (atIdx !== -1) {
    const rawUser = rest.slice(0, atIdx).trim();
    rest = rest.slice(atIdx + 1).trim();
    if (!rawUser || rawUser.startsWith("-") || !SAFE_REX_ENDPOINT_USER_RE.test(rawUser)) {
      return null;
    }
    user = rawUser;
    hasExplicitUser = true;
  } else {
    const fb = typeof fallbackUser === "string" && fallbackUser.trim() ? fallbackUser.trim() : defaultRexFallbackUser();
    if (!SAFE_REX_ENDPOINT_USER_RE.test(fb) || fb.startsWith("-")) {
      return null;
    }
    user = fb;
  }

  if (!rest) return null;

  let host = "";
  let port = DEFAULT_SSH_PORT;
  let hasExplicitPort = false;

  if (rest.startsWith("[")) {
    const closeIdx = rest.indexOf("]");
    if (closeIdx === -1) return null;
    host = rest.slice(1, closeIdx);
    const afterBracket = rest.slice(closeIdx + 1);
    if (afterBracket) {
      if (!afterBracket.startsWith(":")) return null;
      const portStr = afterBracket.slice(1);
      if (!/^\d{1,5}$/.test(portStr)) return null;
      const parsedPort = Number(portStr);
      if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) return null;
      port = parsedPort;
      hasExplicitPort = true;
    }
    if (net.isIPv6(host) === false) return null;
  } else {
    const firstColon = rest.indexOf(":");
    const lastColon = rest.lastIndexOf(":");
    if (firstColon === -1) {
      host = rest;
    } else if (firstColon === lastColon) {
      host = rest.slice(0, firstColon);
      const portStr = rest.slice(firstColon + 1);
      if (!/^\d{1,5}$/.test(portStr)) return null;
      const parsedPort = Number(portStr);
      if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) return null;
      port = parsedPort;
      hasExplicitPort = true;
    } else {
      // Multiple colons: valid only as a bare IPv6 literal without port.
      if (!net.isIPv6(rest)) return null;
      host = rest;
    }
  }

  if (!host || host.startsWith("-") || !SAFE_REX_ENDPOINT_HOST_RE.test(host)) {
    return null;
  }
  if (isLoopbackOrUnspecifiedHost(host)) {
    return null;
  }

  return {
    raw: trimmed,
    host,
    port,
    user,
    hasExplicitUser,
    hasExplicitPort,
  };
}

function parseFirstJsonValue(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    /* scan for first balanced JSON object or array */
  }
  for (let start = 0; start < trimmed.length; start++) {
    const open = trimmed[start];
    if (open !== "{" && open !== "[") continue;
    const close = open === "{" ? "}" : "]";
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < trimmed.length; i++) {
      const ch = trimmed[i]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === open) {
        depth++;
      } else if (ch === close) {
        depth--;
        if (depth === 0) {
          try {
            return JSON.parse(trimmed.slice(start, i + 1));
          } catch {
            break;
          }
        }
      }
    }
  }
  return null;
}

function extractRexHostsFromListOutput(parsed: unknown): {
  entries: RexHostEntry[];
  localHostId: string | null;
} {
  const entries: RexHostEntry[] = [];
  let localHostId: string | null = null;

  const pushArray = (rawArr: unknown, defaultFrom?: string) => {
    for (const item of parseRexHostsArray(rawArr)) {
      const existingFrom = typeof item.from === "string" && item.from.trim() ? item.from.trim() : undefined;
      entries.push({
        ...item,
        ...(existingFrom ? { from: existingFrom } : defaultFrom ? { from: defaultFrom } : {}),
      });
    }
  };

  if (Array.isArray(parsed)) {
    pushArray(parsed);
    return { entries, localHostId };
  }
  if (!parsed || typeof parsed !== "object") {
    return { entries, localHostId };
  }
  const obj = parsed as Record<string, unknown>;
  for (const key of ["local_host_id", "this_machine_host_id", "host_id"] as const) {
    if (typeof obj[key] === "string" && (obj[key] as string).trim()) {
      localHostId = (obj[key] as string).trim();
      break;
    }
  }
  if (Array.isArray(obj.hosts)) {
    pushArray(obj.hosts);
  }
  const collectSection = (section: unknown, defaultFrom: string) => {
    if (Array.isArray(section)) {
      pushArray(section, defaultFrom);
    } else if (section && typeof section === "object") {
      const secObj = section as Record<string, unknown>;
      if (Array.isArray(secObj.hosts)) {
        pushArray(secObj.hosts, defaultFrom);
      }
      if (
        !localHostId &&
        (defaultFrom === "this_machine" || secObj.this_machine === true) &&
        typeof secObj.host_id === "string" &&
        secObj.host_id.trim()
      ) {
        localHostId = secObj.host_id.trim();
      }
    }
  };
  if ("home" in obj) collectSection(obj.home, "home");
  if ("this_machine" in obj) collectSection(obj.this_machine, "this_machine");
  if ("local" in obj) collectSection(obj.local, "this_machine");
  return { entries, localHostId };
}

function deriveMachineAliasFromRexLabel(label: string): string {
  const lower = label.trim().toLowerCase();
  const direct = validateRemoteMachineAlias(lower);
  if (direct.ok) return direct.value;
  return sanitizeRemoteHostnameToAlias(label);
}

/**
 * Discover remote-only Rex hosts across the user's Rex `home` server and `this_machine`'s local
 * Rex server via `rex hosts list --json` (falling back to `rex api call hosts.list`).
 *
 * Strictly excludes unix sockets, named pipes, loopback/unspecified addresses, and entries
 * matching the local Rex server's `host_id`.
 *
 * Fails closed under `PI_TEST_ISOLATED === "1"` when no `deps.runRex` mock is injected.
 */
export async function discoverRemoteRexHosts(
  deps: RexDeps & { localHostId?: string | null; fallbackUser?: string } = {},
): Promise<DiscoverRemoteRexHostsResult> {
  const log = deps.logger ?? defaultLog;
  const bin = deps.rexBin ?? REX_DEFAULT_BIN;
  const env = deps.env ?? process.env;
  const primaryArgs = ["hosts", "list", "--json"] as const;
  const primaryCommand = formatRexCommand(bin, primaryArgs);

  // Issue #2000 test isolation: never dial the live host Rex server from unit tests.
  if (env.PI_TEST_ISOLATED === "1" && typeof deps.runRex !== "function") {
    const msg = "Rex remote host discovery is disabled under PI_TEST_ISOLATED=1 without an injected runRex runner.";
    log.debug?.("rex_discover_hosts_isolated_fail_closed");
    return {
      ok: false,
      hosts: [],
      command: primaryCommand,
      exitCode: 1,
      stderr: msg,
      error: msg,
      isolated: true,
    };
  }

  const runRex = deps.runRex ?? defaultRunRex;
  let rawEntries: RexHostEntry[] = [];
  let localHostId: string | null =
    typeof deps.localHostId === "string" && deps.localHostId.trim() ? deps.localHostId.trim() : null;
  let command = primaryCommand;
  let usedFallback = false;

  const primaryRes = await runRex(bin, primaryArgs, { timeoutMs: deps.timeoutMs ?? 8_000, env });
  const primaryParsed =
    primaryRes.exitCode === 0 && !primaryRes.notFound ? parseFirstJsonValue(primaryRes.stdout) : null;

  if (primaryParsed !== null && (Array.isArray(primaryParsed) || typeof primaryParsed === "object")) {
    const extracted = extractRexHostsFromListOutput(primaryParsed);
    rawEntries = extracted.entries;
    if (localHostId === null && extracted.localHostId) {
      localHostId = extracted.localHostId;
    }
  } else if (primaryRes.notFound) {
    const stderr = primaryRes.stderr.trim();
    return {
      ok: false,
      hosts: [],
      command: primaryCommand,
      exitCode: primaryRes.exitCode,
      stderr,
      error: formatRexFailureMessage({
        action: "hosts list --json",
        command: primaryCommand,
        exitCode: primaryRes.exitCode,
        stderr,
        missing: "local",
      }),
    };
  } else {
    log.debug?.("rex_hosts_list_json_fallback", {
      exitCode: primaryRes.exitCode,
      stderr: primaryRes.stderr.trim().slice(0, 160),
    });
    const fallbackRes = await listRexHosts(deps);
    if (!fallbackRes.ok) {
      return {
        ok: false,
        hosts: [],
        command: fallbackRes.command,
        exitCode: fallbackRes.exitCode,
        stderr: fallbackRes.stderr,
        error: fallbackRes.error,
      };
    }
    rawEntries = fallbackRes.hosts;
    command = fallbackRes.command;
    usedFallback = true;
  }

  // Fail-closed local host_id lookup when candidate entries carry host_id so this_machine cannot enter the remote pool.
  const hasAnyHostId = rawEntries.some((e) => typeof e.host_id === "string" && e.host_id.trim().length > 0);
  if (deps.localHostId === undefined && localHostId === null && hasAnyHostId) {
    const statusArgs = ["api", "call", "server.status"] as const;
    const statusCommand = formatRexCommand(bin, statusArgs);
    const statusRes = await runRex(bin, statusArgs, {
      timeoutMs: Math.min(deps.timeoutMs ?? 8_000, 4_000),
      env,
    });
    const statusObj =
      statusRes.exitCode === 0 && !statusRes.notFound ? parseFirstJsonObject(statusRes.stdout) : null;
    if (!statusObj) {
      const stderr = statusRes.stderr.trim() || "Invalid JSON from rex api call server.status";
      log.warn?.("rex_discover_hosts_local_status_failed", {
        exitCode: statusRes.exitCode,
        stderr: stderr.slice(0, 200),
      });
      return {
        ok: false,
        hosts: [],
        command: statusCommand,
        exitCode: statusRes.exitCode || 1,
        stderr,
        error: `Could not determine local Rex server host_id via ${statusCommand} to safely exclude this machine from remote discovery (${stderr}).`,
      };
    }
    const hid = typeof statusObj.host_id === "string" ? statusObj.host_id.trim() : "";
    if (hid) localHostId = hid;
  }

  const localHostIdLower = localHostId ? localHostId.toLowerCase() : null;
  const fallbackUser = deps.fallbackUser ?? defaultRexFallbackUser();
  const discovered: DiscoveredRexRemoteHost[] = [];
  const seenLabels = new Set<string>();
  const seenIds = new Set<string>();
  const seenHostIds = new Set<string>();
  const seenEndpoints = new Set<string>();

  for (const entry of rawEntries) {
    const label = entry.label.trim();
    if (!label) continue;

    const entryHostId = typeof entry.host_id === "string" && entry.host_id.trim() ? entry.host_id.trim() : null;
    if (localHostIdLower && entryHostId && entryHostId.toLowerCase() === localHostIdLower) {
      continue;
    }

    let parsedPrimary: ParsedRemoteRexEndpoint | null = null;
    for (const ep of entry.endpoints) {
      const parsed = parseRemoteRexEndpoint(ep, fallbackUser);
      if (parsed) {
        parsedPrimary = parsed;
        break;
      }
    }
    if (!parsedPrimary) {
      continue;
    }

    const entryId = typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : null;
    const labelKey = label.toLowerCase();
    const endpointKey = `${normalizeRexHostKey(parsedPrimary.host)}:${parsedPrimary.port}:${parsedPrimary.user.toLowerCase()}`;
    if (
      seenLabels.has(labelKey) ||
      (entryId && seenIds.has(entryId)) ||
      (entryHostId && seenHostIds.has(entryHostId.toLowerCase())) ||
      seenEndpoints.has(endpointKey)
    ) {
      continue;
    }

    seenLabels.add(labelKey);
    if (entryId) seenIds.add(entryId);
    if (entryHostId) seenHostIds.add(entryHostId.toLowerCase());
    seenEndpoints.add(endpointKey);

    discovered.push({
      label,
      alias: deriveMachineAliasFromRexLabel(label),
      id: entryId,
      hostId: entryHostId,
      host: parsedPrimary.host,
      port: parsedPrimary.port,
      user: parsedPrimary.user,
      hasExplicitUser: parsedPrimary.hasExplicitUser,
      endpoints: [...entry.endpoints],
      source: typeof entry.source === "string" && entry.source.trim() ? entry.source.trim() : null,
      managedBy: typeof entry.managed_by === "string" && entry.managed_by.trim() ? entry.managed_by.trim() : null,
      addedFrom: typeof entry.added_from === "string" && entry.added_from.trim() ? entry.added_from.trim() : null,
      from: typeof entry.from === "string" && entry.from.trim() ? entry.from.trim() : null,
      piConfigManaged: isPiConfigManagedRexHost(entry),
    });
  }

  log.debug?.("rex_discover_hosts_done", {
    totalRaw: rawEntries.length,
    remoteCount: discovered.length,
    usedFallback,
    hasLocalHostId: Boolean(localHostId),
  });
  return { ok: true, hosts: discovered, command, usedFallback, localHostId };
}

function findConfiguredMatchForDiscoveredRexHost(
  host: DiscoveredRexRemoteHost,
  configured: readonly RemoteMachineRecord[],
): { machine: RemoteMachineRecord; matchedBy: string } | null {
  const labelLower = host.label.toLowerCase();
  const aliasLower = host.alias.toLowerCase();
  const hostIdLower = host.hostId?.toLowerCase() ?? null;
  const hostEndpoints = host.endpoints
    .map((ep) => parseRemoteRexEndpoint(ep, host.user))
    .filter((ep): ep is ParsedRemoteRexEndpoint => ep !== null);
  const endpointsToCheck =
    hostEndpoints.length > 0
      ? hostEndpoints
      : [
          {
            raw: `${host.user}@${host.host}:${host.port}`,
            host: host.host,
            port: host.port,
            user: host.user,
            hasExplicitUser: host.hasExplicitUser,
            hasExplicitPort: true,
          },
        ];

  for (const m of configured) {
    if (host.id && m.rexId && m.rexId === host.id) {
      return { machine: m, matchedBy: "rex_id" };
    }
    if (hostIdLower && m.rexHostId && m.rexHostId.toLowerCase() === hostIdLower) {
      return { machine: m, matchedBy: "host_id" };
    }
    const mAlias = m.alias.toLowerCase();
    if (mAlias === labelLower || mAlias === aliasLower) {
      return { machine: m, matchedBy: "alias" };
    }
    const mHostKey = normalizeRexHostKey(m.host);
    const mUserLower = m.user.toLowerCase();
    for (const ep of endpointsToCheck) {
      const epHostKey = normalizeRexHostKey(ep.host);
      if (epHostKey === mHostKey && ep.port === m.port) {
        if (ep.user.toLowerCase() === mUserLower) {
          return { machine: m, matchedBy: "endpoint" };
        }
        return { machine: m, matchedBy: "host_port" };
      }
    }
  }
  return null;
}

/**
 * Annotate discovered remote Rex hosts against currently configured `remote_machines`,
 * deduplicating by Rex `id`/`host_id`, case-insensitive `alias`, normalized `(host, port, user)`,
 * and case-insensitive `(host, port)`.
 */
export function annotateDiscoveredRexHosts(
  discovered: readonly DiscoveredRexRemoteHost[],
  configured: readonly RemoteMachineRecord[],
): AnnotatedRexRemoteHost[] {
  return discovered.map((d) => {
    const match = findConfiguredMatchForDiscoveredRexHost(d, configured);
    const alreadyConfigured = match !== null;
    const blockedManaged = !alreadyConfigured && d.piConfigManaged;
    return {
      label: d.label,
      alias: d.alias,
      id: d.id,
      hostId: d.hostId,
      host: d.host,
      port: d.port,
      user: d.user,
      endpoints: [...d.endpoints],
      source: d.source,
      managedBy: d.managedBy,
      addedFrom: d.addedFrom,
      from: d.from,
      alreadyConfigured,
      matchedAlias: match?.machine.alias ?? null,
      importable: !alreadyConfigured && !blockedManaged,
      reason: alreadyConfigured
        ? `Already configured as "${match.machine.alias}" (${match.matchedBy})`
        : blockedManaged
          ? "pi_config_managed"
          : null,
    };
  });
}

/**
 * Find whether a candidate machine being added via `machines.add` already exists in Rex
 * (matching user-owned remote Rex hosts by case-insensitive `label`/`alias` OR normalized `(host, port, user)` endpoint).
 */
export function findMatchingRexRemoteHost(
  candidate: Pick<RemoteMachineRecord, "alias" | "host" | "port" | "user">,
  discovered: readonly DiscoveredRexRemoteHost[],
): { host: DiscoveredRexRemoteHost; matchedBy: "label" | "endpoint" } | null {
  const candAlias = candidate.alias.trim().toLowerCase();
  const candHost = normalizeRexHostKey(candidate.host);
  const candPort = candidate.port;
  const candUser = candidate.user.trim().toLowerCase();

  for (const d of discovered) {
    if (d.piConfigManaged) continue;
    if (d.label.toLowerCase() === candAlias || d.alias.toLowerCase() === candAlias) {
      return { host: d, matchedBy: "label" };
    }
    const parsedEps = d.endpoints
      .map((ep) => parseRemoteRexEndpoint(ep, d.user))
      .filter((ep): ep is ParsedRemoteRexEndpoint => ep !== null);
    const endpointsToCheck =
      parsedEps.length > 0
        ? parsedEps
        : [
            {
              raw: `${d.user}@${d.host}:${d.port}`,
              host: d.host,
              port: d.port,
              user: d.user,
              hasExplicitUser: d.hasExplicitUser,
              hasExplicitPort: true,
            },
          ];
    for (const ep of endpointsToCheck) {
      if (
        normalizeRexHostKey(ep.host) === candHost &&
        ep.port === candPort &&
        (ep.user.toLowerCase() === candUser || !ep.hasExplicitUser)
      ) {
        return { host: d, matchedBy: "endpoint" };
      }
    }
  }
  return null;
}

/**
 * Idempotently sync a configured remote machine into the local Rex server's native host registry
 * (`rex api call hosts.list` + `hosts.put`). Stamps `managed_by: "pi-config"` ownership so user-owned
 * or `init.lua`-declared Rex hosts with the same label are never overwritten. Fail-soft with `log.warn`
 * when the local Rex server is unavailable or lacks a state directory (`not_supported`).
 */
export async function syncRexHostEntry(
  machine: Pick<RemoteMachineRecord, "alias" | "user" | "host" | "port">,
  deps: RexDeps & { hostId?: string | null; previousAlias?: string | null } = {},
): Promise<SyncRexHostResult> {
  const log = deps.logger ?? defaultLog;
  const bin = deps.rexBin ?? REX_DEFAULT_BIN;
  const runRex = deps.runRex ?? defaultRunRex;
  const label = machine.alias.trim();
  const labelLower = label.toLowerCase();
  const prevAlias = typeof deps.previousAlias === "string" ? deps.previousAlias.trim() : "";
  const prevAliasLower = prevAlias.toLowerCase();
  if (!label || CONTROL_CHAR_RE.test(label) || label.length > 64) {
    const msg = `Invalid Rex host label: "${machine.alias}"`;
    log.warn?.("rex_host_sync_invalid_label", { alias: machine.alias });
    return { ok: false, command: `${bin} api call hosts.put`, exitCode: 1, stderr: msg, error: msg };
  }
  const endpoint = formatRexSshTarget(machine);
  const hostId = typeof deps.hostId === "string" && deps.hostId.trim() ? deps.hostId.trim() : undefined;

  const listRes = await listRexHosts(deps);
  if (!listRes.ok) {
    log.warn?.("rex_host_sync_list_failed", {
      alias: label,
      endpoint,
      exitCode: listRes.exitCode,
      stderr: listRes.stderr.slice(0, 200),
    });
    return {
      ok: false,
      command: listRes.command,
      exitCode: listRes.exitCode,
      stderr: listRes.stderr,
      error: listRes.error,
    };
  }

  const existingAtTarget = listRes.hosts.find((h) => h.label.toLowerCase() === labelLower);
  if (existingAtTarget && !isPiConfigManagedRexHost(existingAtTarget)) {
    const detail = `Rex host label "${label}" is already owned by a user-managed Rex host entry; refusing to overwrite it.`;
    log.warn?.("rex_host_sync_unowned_collision", {
      alias: label,
      existingId: existingAtTarget.id ?? null,
      source: existingAtTarget.source ?? null,
    });
    return {
      ok: false,
      command: listRes.command,
      exitCode: 1,
      stderr: detail,
      error: detail,
    };
  }

  let sourceEntry: RexHostEntry | undefined = existingAtTarget;
  let renamedInPlace = false;
  if (!existingAtTarget && prevAlias.length > 0 && prevAliasLower !== labelLower) {
    const prevEntry = listRes.hosts.find((h) => h.label.toLowerCase() === prevAliasLower);
    if (prevEntry && !isPiConfigManagedRexHost(prevEntry)) {
      log.warn?.("rex_host_sync_previous_unowned", {
        previousAlias: prevAlias,
        alias: label,
        existingId: prevEntry.id ?? null,
        source: prevEntry.source ?? null,
      });
    } else if (prevEntry && typeof prevEntry.id === "string" && prevEntry.id.trim().length > 0) {
      sourceEntry = prevEntry;
      renamedInPlace = true;
    }
  } else if (
    existingAtTarget &&
    prevAlias.length > 0 &&
    prevAlias !== label &&
    prevAliasLower === labelLower &&
    typeof existingAtTarget.id === "string" &&
    existingAtTarget.id.trim().length > 0
  ) {
    renamedInPlace = true;
  }

  const preservedFields: Record<string, unknown> = {};
  if (sourceEntry) {
    for (const [k, v] of Object.entries(sourceEntry)) {
      if (k === "source" || k === "updated_at") continue;
      preservedFields[k] = v;
    }
  }
  const hostPayload: Record<string, unknown> = {
    ...preservedFields,
    label,
    endpoints: [endpoint],
    added_from: typeof preservedFields.added_from === "string" && preservedFields.added_from ? preservedFields.added_from : REX_HOST_MANAGED_BY,
    managed_by: REX_HOST_MANAGED_BY,
    ...(hostId ? { host_id: hostId } : {}),
    ...(sourceEntry?.id ? { id: sourceEntry.id } : {}),
  };

  const args = ["api", "call", "hosts.put", JSON.stringify({ host: hostPayload })] as const;
  const command = formatRexCommand(bin, args);
  const res = await runRex(bin, args, { timeoutMs: deps.timeoutMs ?? 8_000, env: deps.env });
  if (res.exitCode !== 0 || res.notFound) {
    const stderr = res.stderr.trim();
    log.warn?.("rex_host_sync_put_failed", {
      alias: label,
      endpoint,
      exitCode: res.exitCode,
      stderr: stderr.slice(0, 200),
    });
    return {
      ok: false,
      command,
      exitCode: res.exitCode,
      stderr,
      error: formatRexFailureMessage({
        action: `api call hosts.put (${label})`,
        target: endpoint,
        command,
        exitCode: res.exitCode,
        stderr,
        missing: res.notFound ? "local" : undefined,
      }),
    };
  }

  const parsed = parseFirstJsonObject(res.stdout);
  const storedObj =
    parsed?.host && typeof parsed.host === "object" && !Array.isArray(parsed.host)
      ? (parsed.host as Record<string, unknown>)
      : hostPayload;
  const storedEntry: RexHostEntry = {
    ...storedObj,
    label: typeof storedObj.label === "string" ? storedObj.label : label,
    endpoints: Array.isArray(storedObj.endpoints)
      ? storedObj.endpoints.filter((e): e is string => typeof e === "string")
      : [endpoint],
  };
  const hash = typeof parsed?.hash === "string" ? parsed.hash : null;

  // Refresh in-memory host caches for this runner.
  rexHostsByRunner.delete(runRex);
  if (renamedInPlace && prevAlias && prevAliasLower !== storedEntry.label.toLowerCase()) {
    deleteSyncedRexHost(runRex, prevAlias);
  }
  recordSyncedRexHost(runRex, storedEntry.label, endpoint);
  log.info?.("rex_host_synced", {
    alias: storedEntry.label,
    endpoint,
    id: storedEntry.id ?? null,
    hostId: storedEntry.host_id ?? null,
    created: !sourceEntry?.id,
    renamedInPlace,
    ...(renamedInPlace ? { previousAlias: prevAlias } : {}),
  });
  return { ok: true, host: storedEntry, hash, created: !sourceEntry?.id, renamedInPlace, command };
}

/**
 * Remove a remote machine from the local Rex server's native host registry (`hosts.list` + `hosts.remove`).
 * Fail-soft with `log.warn` when the local Rex server is unavailable or lacks a state directory.
 */
export async function removeRexHostEntry(alias: string, deps: RexDeps = {}): Promise<RemoveRexHostResult> {
  const log = deps.logger ?? defaultLog;
  const bin = deps.rexBin ?? REX_DEFAULT_BIN;
  const runRex = deps.runRex ?? defaultRunRex;
  const label = alias.trim();
  if (!label) {
    return {
      ok: false,
      removed: false,
      alias,
      command: `${bin} api call hosts.remove`,
      exitCode: 1,
      stderr: "Host alias is required",
      error: "Host alias is required",
    };
  }

  const listRes = await listRexHosts(deps);
  if (!listRes.ok) {
    log.warn?.("rex_host_remove_list_failed", {
      alias: label,
      exitCode: listRes.exitCode,
      stderr: listRes.stderr.slice(0, 200),
    });
    return {
      ok: false,
      removed: false,
      alias: label,
      command: listRes.command,
      exitCode: listRes.exitCode,
      stderr: listRes.stderr,
      error: listRes.error,
    };
  }

  const existing = listRes.hosts.find((h) => h.label.toLowerCase() === label.toLowerCase());
  deleteSyncedRexHost(runRex, label);
  if (!existing?.id) {
    return {
      ok: true,
      removed: false,
      alias: label,
      hash: listRes.hash,
      command: listRes.command,
    };
  }
  if (!isPiConfigManagedRexHost(existing)) {
    log.warn?.("rex_host_remove_skipped_unowned", {
      alias: label,
      existingId: existing.id,
      source: existing.source ?? null,
    });
    return {
      ok: true,
      removed: false,
      alias: label,
      hash: listRes.hash,
      command: listRes.command,
    };
  }

  const args = ["api", "call", "hosts.remove", JSON.stringify({ id: existing.id })] as const;
  const command = formatRexCommand(bin, args);
  const res = await runRex(bin, args, { timeoutMs: deps.timeoutMs ?? 8_000, env: deps.env });
  if (res.exitCode !== 0 || res.notFound) {
    const stderr = res.stderr.trim();
    log.warn?.("rex_host_remove_failed", {
      alias: label,
      id: existing.id,
      exitCode: res.exitCode,
      stderr: stderr.slice(0, 200),
    });
    return {
      ok: false,
      removed: false,
      alias: label,
      command,
      exitCode: res.exitCode,
      stderr,
      error: formatRexFailureMessage({
        action: `api call hosts.remove (${label})`,
        command,
        exitCode: res.exitCode,
        stderr,
        missing: res.notFound ? "local" : undefined,
      }),
    };
  }

  const parsed = parseFirstJsonObject(res.stdout);
  const removed = typeof parsed?.removed === "boolean" ? parsed.removed : true;
  const hash = typeof parsed?.hash === "string" ? parsed.hash : null;
  rexHostsByRunner.delete(runRex);
  log.info?.("rex_host_removed", { alias: label, id: existing.id, removed });
  return { ok: true, removed, alias: label, id: existing.id, hash, command };
}

/**
 * Resolve the Rex `-S` target for a remote machine:
 * - Returns the synced native Rex host label (`machine.alias`) when registered in local `hosts.list`
 *   with a matching endpoint and no per-machine `identityFile` override requires a raw SSH target.
 * - Falls back cleanly to `formatRexSshTarget(machine)` otherwise.
 */
export async function resolveRexServerTarget(
  machine: Pick<RemoteMachineRecord, "user" | "host" | "port" | "identityFile"> & {
    alias?: string;
    rexLabel?: string;
  },
  deps: RexDeps & { refresh?: boolean } = {},
): Promise<string> {
  const sshTarget = formatRexSshTarget(machine);
  const rawIdentity = typeof machine.identityFile === "string" ? machine.identityFile.trim() : "";
  const lookupLabel =
    (typeof machine.rexLabel === "string" && machine.rexLabel.trim()) ||
    (typeof machine.alias === "string" && machine.alias.trim()) ||
    "";
  if (rawIdentity || !lookupLabel) {
    return sshTarget;
  }

  const runRex = deps.runRex ?? defaultRunRex;
  const cached = !deps.refresh ? rexHostsByRunner.get(runRex) : undefined;
  let hosts: RexHostEntry[] | null =
    cached && Date.now() - cached.fetchedAt < REX_HOSTS_CACHE_TTL_MS ? cached.hosts : null;

  if (!hosts) {
    const listRes = await listRexHosts(deps);
    if (!listRes.ok) {
      return sshTarget;
    }
    hosts = listRes.hosts;
  }

  const machineHostKey = normalizeRexHostKey(machine.host);
  const machineUserLower = machine.user.trim().toLowerCase();
  const machinePort = Number.isInteger(machine.port) && machine.port > 0 ? machine.port : DEFAULT_SSH_PORT;
  const matched = hosts.find((h) => {
    if (h.label.toLowerCase() !== lookupLabel.toLowerCase()) return false;
    if (h.endpoints.includes(sshTarget)) return true;
    return h.endpoints.some((ep) => {
      const parsed = parseRemoteRexEndpoint(ep, machine.user);
      if (!parsed) return false;
      return (
        normalizeRexHostKey(parsed.host) === machineHostKey &&
        parsed.port === machinePort &&
        (!parsed.hasExplicitUser || parsed.user.toLowerCase() === machineUserLower)
      );
    });
  });
  if (matched) {
    recordSyncedRexHost(runRex, matched.label, sshTarget);
    return matched.label;
  }
  return sshTarget;
}

async function resolveTargetForRexOp(
  machine: Pick<RemoteMachineRecord, "user" | "host" | "port" | "identityFile"> & {
    alias?: string;
    rexLabel?: string;
    rexImported?: boolean;
  },
  deps: RexDeps = {},
): Promise<string> {
  const sshTarget = formatRexSshTarget(machine);
  const rawIdentity = typeof machine.identityFile === "string" ? machine.identityFile.trim() : "";
  const alias = typeof machine.alias === "string" ? machine.alias.trim() : "";
  const lookupLabel = (typeof machine.rexLabel === "string" && machine.rexLabel.trim()) || alias;
  if (rawIdentity || !lookupLabel || deps.useHostRegistry === false) {
    return sshTarget;
  }
  const runRex = deps.runRex ?? defaultRunRex;
  if (deps.useHostRegistry === true || machine.rexImported === true) {
    return await resolveRexServerTarget(machine, deps);
  }
  const synced = syncedRexHostLabelByRunner.get(runRex)?.get(lookupLabel.toLowerCase());
  if (synced && synced.endpoint === sshTarget) {
    return synced.label;
  }
  if (runRex === defaultRunRex) {
    return await resolveRexServerTarget(machine, deps);
  }
  return sshTarget;
}

// ── Zero-Window `pi-peers` Session Management (`session.list` / `session.create`) ──

const rexPeersSessionCacheByRunner = new WeakMap<RexRunner, Map<string, string>>();
const rexPeersSessionInFlightByRunner = new WeakMap<
  RexRunner,
  Map<string, Promise<EnsureRexPeersSessionResult>>
>();

function getCachedRexPeersSession(target: string, deps: RexDeps = {}): string | null {
  const runRex = deps.runRex ?? defaultRunRex;
  return rexPeersSessionCacheByRunner.get(runRex)?.get(target) ?? null;
}

function setCachedRexPeersSession(target: string, sessionId: string, deps: RexDeps = {}): void {
  const runRex = deps.runRex ?? defaultRunRex;
  let cache = rexPeersSessionCacheByRunner.get(runRex);
  if (!cache) {
    cache = new Map();
    rexPeersSessionCacheByRunner.set(runRex, cache);
  }
  cache.set(target, sessionId);
}

/** Evict a cached `pi-peers` session ID (e.g. after remote Rex server restart). */
export function invalidateRexPeersSession(target: string, deps: RexDeps = {}): void {
  const runRex = deps.runRex ?? defaultRunRex;
  rexPeersSessionCacheByRunner.get(runRex)?.delete(target);
}

/** Clear all cached `pi-peers` sessions for the given runner (or default runner). */
export function clearRexPeersSessionCache(deps?: Pick<RexDeps, "runRex">): void {
  const runRex = deps?.runRex ?? defaultRunRex;
  rexPeersSessionCacheByRunner.delete(runRex);
  rexPeersSessionInFlightByRunner.delete(runRex);
}

function findPiPeersSessionId(parsed: Record<string, unknown> | null): string | null {
  if (!parsed || !Array.isArray(parsed.sessions)) return null;
  // `session.list` returns sessions in creation order; pick the canonical oldest `pi-peers` session.
  for (const item of parsed.sessions) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (rec.label === REX_PEERS_SESSION_LABEL && typeof rec.session_id === "string") {
      const sid = rec.session_id.trim();
      if (sid) return sid;
    }
  }
  return null;
}

/**
 * Find or lazily create ONE **0-window** `pi-peers` session on the target Rex server via
 * `rex -S <target> api call session.list` and (if missing) `session.create` (omitting `initial_windows`).
 *
 * Safe across multiple simultaneous Pi instances (zero session sprawl, in-memory cached per target
 * with concurrent-call coalescing, and clean `conflict` re-list recovery).
 *
 * `skipCache` lists the sessions again but still joins a call already in flight; `forceRefresh`
 * does not join one, because that call may return the session that was just reported missing.
 */
export async function ensureRexPeersSession(
  machine: Pick<RemoteMachineRecord, "user" | "host" | "port" | "identityFile"> & { alias?: string },
  deps: RexDeps & { forceRefresh?: boolean; skipCache?: boolean; idempotencyKey?: string } = {},
): Promise<EnsureRexPeersSessionResult> {
  const bin = deps.rexBin ?? REX_DEFAULT_BIN;
  const runRex = deps.runRex ?? defaultRunRex;
  const sshTarget = formatRexSshTarget(machine);
  const serverTarget = await resolveTargetForRexOp(machine, deps);
  const log = deps.logger ?? defaultLog;

  if (!deps.forceRefresh && !deps.skipCache) {
    const cached = getCachedRexPeersSession(serverTarget, deps);
    if (cached) {
      return {
        ok: true,
        sessionId: cached,
        created: false,
        target: serverTarget,
        command: formatRexCommand(bin, ["-S", serverTarget, "api", "call", "session.list"]),
      };
    }
  }

  let inFlightMap = rexPeersSessionInFlightByRunner.get(runRex);
  if (!inFlightMap) {
    inFlightMap = new Map();
    rexPeersSessionInFlightByRunner.set(runRex, inFlightMap);
  }
  const existingPromise = !deps.forceRefresh ? inFlightMap.get(serverTarget) : undefined;
  if (existingPromise) {
    return await existingPromise;
  }

  const work = (async (): Promise<EnsureRexPeersSessionResult> => {
    return await withRexIdentityFileEnv(machine, deps.env, async (env) => {
      const listArgs = ["-S", serverTarget, "api", "call", "session.list"] as const;
      const listCmd = formatRexCommand(bin, listArgs);
      const listRes = await runRex(bin, listArgs, {
        timeoutMs: deps.timeoutMs ?? 10_000,
        env,
      });
      if (listRes.exitCode !== 0 || listRes.notFound) {
        return {
          ok: false,
          target: serverTarget,
          command: listCmd,
          exitCode: listRes.exitCode,
          stderr: listRes.stderr.trim(),
          error: formatRexFailureMessage({
            action: "api call session.list",
            target: sshTarget,
            command: listCmd,
            exitCode: listRes.exitCode,
            stderr: listRes.stderr.trim(),
            missing: listRes.notFound ? "local" : undefined,
          }),
        };
      }

      const existingSid = findPiPeersSessionId(parseFirstJsonObject(listRes.stdout));
      if (existingSid) {
        setCachedRexPeersSession(serverTarget, existingSid, deps);
        log.debug?.("rex_peers_session_reused", { target: serverTarget, sessionId: existingSid });
        return { ok: true, sessionId: existingSid, created: false, target: serverTarget, command: listCmd };
      }

      // Use a stable target-scoped idempotency key so concurrent Pi/hub processes deduplicate into ONE `pi-peers`
      // session; on `skipCache`/`forceRefresh` (recovery after a destroyed session returned `session_not_found`), mint a fresh
      // key so Rex creates a new session rather than replaying the destroyed session ID.
      const rawIdemKey =
        typeof deps.idempotencyKey === "string" && deps.idempotencyKey.trim()
          ? deps.idempotencyKey.trim()
          : deps.forceRefresh || deps.skipCache
            ? `pi-config:session:${REX_PEERS_SESSION_LABEL}:${crypto.randomUUID()}`
            : `pi-config:session:${REX_PEERS_SESSION_LABEL}:${serverTarget}`;
      const createPayload = {
        label: REX_PEERS_SESSION_LABEL,
        idempotency_key: truncateUtf8Bytes(rawIdemKey, 128),
      };
      const createArgs = ["-S", serverTarget, "api", "call", "session.create", JSON.stringify(createPayload)] as const;
      const createCmd = formatRexCommand(bin, createArgs);
      const createRes = await runRex(bin, createArgs, {
        timeoutMs: deps.timeoutMs ?? 10_000,
        env,
      });

      if (createRes.exitCode === 0 && !createRes.notFound) {
        const parsedCreate = parseFirstJsonObject(createRes.stdout);
        const createdSid =
          typeof parsedCreate?.session_id === "string" ? parsedCreate.session_id.trim() : "";
        if (createdSid) {
          setCachedRexPeersSession(serverTarget, createdSid, deps);
          log.info?.("rex_peers_session_created", {
            target: serverTarget,
            sessionId: createdSid,
            label: REX_PEERS_SESSION_LABEL,
          });
          return { ok: true, sessionId: createdSid, created: true, target: serverTarget, command: createCmd };
        }
      }

      // Handle concurrent creation / conflict cleanly by re-listing once.
      const createStderr = createRes.stderr.trim();
      if (!createRes.notFound && /\bconflict\b/i.test(createStderr)) {
        const retryListRes = await runRex(bin, listArgs, {
          timeoutMs: deps.timeoutMs ?? 10_000,
          env,
        });
        if (retryListRes.exitCode === 0 && !retryListRes.notFound) {
          const racedSid = findPiPeersSessionId(parseFirstJsonObject(retryListRes.stdout));
          if (racedSid) {
            setCachedRexPeersSession(serverTarget, racedSid, deps);
            log.info?.("rex_peers_session_recovered_after_conflict", {
              target: serverTarget,
              sessionId: racedSid,
            });
            return { ok: true, sessionId: racedSid, created: false, target: serverTarget, command: listCmd };
          }
        }
      }

      const stderrDetail =
        createStderr ||
        (createRes.exitCode === 0
          ? `Missing session_id in rex api call session.create output: ${createRes.stdout.slice(0, 200)}`
          : "");
      return {
        ok: false,
        target: serverTarget,
        command: createCmd,
        exitCode: createRes.exitCode === 0 ? 1 : createRes.exitCode,
        stderr: stderrDetail,
        error: formatRexFailureMessage({
          action: "api call session.create (pi-peers)",
          target: sshTarget,
          command: createCmd,
          exitCode: createRes.exitCode === 0 ? 1 : createRes.exitCode,
          stderr: stderrDetail,
          missing: createRes.notFound ? "local" : undefined,
        }),
      };
    });
  })();

  inFlightMap.set(serverTarget, work);
  try {
    return await work;
  } finally {
    if (inFlightMap.get(serverTarget) === work) {
      inFlightMap.delete(serverTarget);
    }
  }
}

// ── Rex Block Operations (detached `session.new_block` / `wait` / `block.method` / `block.close` / `cp`) ──

/** Build argv for interactive `rex -S ssh://<target> run ... -- <command...>`. Enforces zero `--env` flags. */
export function buildRexRunArgs(
  machine: Pick<RemoteMachineRecord, "user" | "host" | "port">,
  command: readonly string[],
  opts: RexRunOptions = {},
): string[] {
  if (!Array.isArray(command) || command.length === 0) {
    throw new Error("buildRexRunArgs requires a non-empty command array");
  }
  const target = formatRexSshTarget(machine);
  const args: string[] = ["-S", target, "run", `--focus=${opts.focus === true ? "true" : "false"}`];
  if (opts.keepOpen !== false) args.push("--keep-open");
  if (opts.wait === true) args.push("--wait");
  if (opts.label && opts.label.trim()) args.push("--label", opts.label.trim());
  if (opts.cwd && opts.cwd.trim()) args.push("--cwd", opts.cwd.trim());
  if (opts.shell && opts.shell.trim()) args.push(`--shell=${opts.shell.trim()}`);
  if (opts.extraFlags && opts.extraFlags.length > 0) {
    args.push(...opts.extraFlags);
  }
  args.push("--json", "--", ...command);
  assertNoRexSecretEnvFlags(args);
  return args;
}

function truncateUtf8Bytes(input: string, maxBytes: number): string {
  const buf = Buffer.from(input, "utf8");
  if (buf.length <= maxBytes) return input;
  // Walk back from UTF-8 continuation bytes so we never split a multi-byte codepoint.
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end--;
  }
  return buf.subarray(0, end).toString("utf8");
}

/**
 * Build the native Rex `session.new_block` payload for a detached terminal block.
 * Enforces zero `--env` / terminal `options.env` secret persistence.
 */
export function buildRexNewBlockPayload(
  sessionId: string,
  command: readonly string[],
  opts: RexRunOptions = {},
): RexNewBlockPayload {
  const sid = sessionId.trim();
  if (!sid) {
    throw new Error("buildRexNewBlockPayload requires a non-empty sessionId");
  }
  if (!Array.isArray(command) || command.length === 0) {
    throw new Error("buildRexNewBlockPayload requires a non-empty command array");
  }
  if (opts.extraFlags && opts.extraFlags.length > 0) {
    assertNoRexSecretEnvFlags(opts.extraFlags);
  }
  const cleanLabel = opts.label?.trim() ? opts.label.trim().slice(0, 128) : undefined;
  const cleanIdem = opts.idempotencyKey?.trim()
    ? truncateUtf8Bytes(opts.idempotencyKey.trim(), 128)
    : undefined;
  const cleanShell = opts.shell?.trim() || undefined;
  const cleanCwd = opts.cwd?.trim() || undefined;

  return {
    session_id: sid,
    flavor: REX_TERMINAL_SHELL_FLAVOR,
    ...(cleanLabel ? { label: cleanLabel } : {}),
    ...(cleanIdem ? { idempotency_key: cleanIdem } : {}),
    options: {
      command: [...command],
      ...(cleanShell ? { shell: cleanShell } : {}),
      ...(cleanCwd ? { cwd: cleanCwd } : {}),
      exit: { on_completion: opts.keepOpen === false },
    },
  };
}

/**
 * Launch a command in a **detached** remote Rex block via native `session.new_block` inside the
 * 0-window `pi-peers` session (zero windows and zero tabs ever opened in user Rex clients).
 *
 * When `opts.wait === true`, waits for completion using native `rex -S <target> wait` +
 * `rexBlockProcessStatus()` (`block.method` `process`) to obtain the exact exit code.
 */
export async function rexRunBlock(
  machine: Pick<RemoteMachineRecord, "user" | "host" | "port" | "identityFile"> & { alias?: string },
  command: readonly string[],
  opts: RexRunOptions = {},
  deps: RexDeps = {},
): Promise<RexRunResult> {
  if (!Array.isArray(command) || command.length === 0) {
    throw new Error("rexRunBlock requires a non-empty command array");
  }
  if (opts.extraFlags && opts.extraFlags.length > 0) {
    assertNoRexSecretEnvFlags(opts.extraFlags);
  }

  const bin = deps.rexBin ?? REX_DEFAULT_BIN;
  const runRex = deps.runRex ?? defaultRunRex;
  const sshTarget = formatRexSshTarget(machine);
  const serverTarget = await resolveTargetForRexOp(machine, deps);
  const timeoutMs = opts.timeoutMs ?? deps.timeoutMs ?? DEFAULT_REX_TIMEOUT_MS;

  let sessionId = opts.sessionId?.trim() || "";
  if (!sessionId) {
    const sessRes = await ensureRexPeersSession(machine, deps);
    if (!sessRes.ok) {
      return {
        ok: false,
        command: sessRes.command,
        exitCode: sessRes.exitCode,
        stderr: sessRes.stderr,
        error: sessRes.error,
      };
    }
    sessionId = sessRes.sessionId;
  }

  const invokeNewBlock = async (sid: string) => {
    const payload = buildRexNewBlockPayload(sid, command, opts);
    const args = ["-S", serverTarget, "api", "call", "session.new_block", JSON.stringify(payload)] as const;
    const displayCmd = formatRexCommand(bin, args);
    const res = await withRexIdentityFileEnv(machine, deps.env, (env) =>
      runRex(bin, args, { timeoutMs, env }),
    );
    return { res, displayCmd, payload };
  };

  let attempt = await invokeNewBlock(sessionId);
  // If a cached `pi-peers` session vanished (e.g. remote Rex restarted), evict cache and retry once.
  if (
    !opts.sessionId &&
    (attempt.res.exitCode !== 0 || attempt.res.notFound) &&
    !attempt.res.notFound &&
    /\bsession_not_found\b/i.test(attempt.res.stderr)
  ) {
    invalidateRexPeersSession(serverTarget, deps);
    const refreshed = await ensureRexPeersSession(machine, { ...deps, forceRefresh: true });
    if (refreshed.ok) {
      sessionId = refreshed.sessionId;
      attempt = await invokeNewBlock(sessionId);
    }
  }

  const { res, displayCmd } = attempt;
  const parsed = parseFirstJsonObject(res.stdout);
  const blockId = extractRexBlockId(parsed);

  if (res.exitCode !== 0 || res.notFound || !blockId) {
    const missing: RexMissingEnd | undefined = res.notFound ? "local" : undefined;
    const stderr =
      res.stderr.trim() ||
      (!blockId && res.exitCode === 0
        ? `Missing block_id/block_ids in rex api call session.new_block output: ${res.stdout.slice(0, 200)}`
        : "");
    return {
      ok: false,
      sessionId,
      command: displayCmd,
      exitCode: res.exitCode === 0 ? 1 : res.exitCode,
      stderr,
      error: formatRexFailureMessage({
        action: "api call session.new_block",
        target: sshTarget,
        command: displayCmd,
        exitCode: res.exitCode === 0 ? 1 : res.exitCode,
        stderr,
        missing,
      }),
    };
  }

  if (opts.wait === true) {
    const waitForSecs = Math.max(1, Math.ceil(timeoutMs / 1000));
    const waitArgs = ["-S", serverTarget, "wait", "-s", sessionId, blockId, "--for", `${waitForSecs}s`, "--json"] as const;
    const waitCmd = formatRexCommand(bin, waitArgs);
    const waitRes = await withRexIdentityFileEnv(machine, deps.env, (env) =>
      runRex(bin, waitArgs, { timeoutMs: timeoutMs + 5_000, env, ...(deps.signal ? { signal: deps.signal } : {}) }),
    );
    if (waitRes.notFound) {
      return {
        ok: false,
        blockId,
        sessionId,
        command: waitCmd,
        exitCode: waitRes.exitCode,
        stderr: waitRes.stderr.trim(),
        error: formatRexFailureMessage({
          action: `wait (${blockId})`,
          target: sshTarget,
          command: waitCmd,
          exitCode: waitRes.exitCode,
          stderr: waitRes.stderr.trim(),
          missing: "local",
        }),
      };
    }

    const waitParsed = parseFirstJsonObject(waitRes.stdout);
    const waitJsonExit =
      typeof waitParsed?.exit_code === "number" && Number.isFinite(waitParsed.exit_code)
        ? waitParsed.exit_code
        : null;
    const procStatus = await rexBlockProcessStatus(machine, blockId, { ...deps, sessionId });

    let finalExitCode: number;
    if (procStatus.ok && procStatus.lastExit !== null) {
      finalExitCode = procStatus.lastExit;
    } else if (waitJsonExit !== null) {
      finalExitCode = waitJsonExit;
    } else if (waitRes.exitCode === 124 || (procStatus.ok && procStatus.running && waitRes.exitCode !== 0)) {
      finalExitCode = 124;
    } else {
      finalExitCode = waitRes.exitCode;
    }

    if (finalExitCode !== 0) {
      const waitErrText =
        (typeof waitParsed?.error === "string" && waitParsed.error.trim()) ||
        waitRes.stderr.trim() ||
        `Detached block ${blockId} exited with status ${finalExitCode}`;
      return {
        ok: false,
        blockId,
        sessionId,
        command: waitCmd,
        exitCode: finalExitCode,
        stderr: waitErrText,
        error: formatRexFailureMessage({
          action: opts.label ? `wait (${opts.label})` : `wait (${blockId})`,
          target: sshTarget,
          command: waitCmd,
          exitCode: finalExitCode,
          stderr: waitErrText,
        }),
      };
    }
  }

  (deps.logger ?? defaultLog).info?.("rex_block_started", {
    target: serverTarget,
    sessionId,
    blockId,
    label: opts.label ?? null,
    idempotencyKey: opts.idempotencyKey ?? null,
    keepOpen: opts.keepOpen !== false,
    detached: true,
  });
  return {
    ok: true,
    blockId,
    sessionId,
    windowId: null,
    raw: parsed ?? {},
    command: displayCmd,
    exitCode: 0,
  };
}

function sliceCapturedLines(rawText: string, tailLines?: number): { text: string; lines: string[] } {
  const allLines = rawText.replace(/\r\n/g, "\n").split("\n");
  if (allLines.length > 0 && allLines[allLines.length - 1] === "") {
    allLines.pop();
  }
  const lines =
    typeof tailLines === "number" && Number.isInteger(tailLines) && tailLines > 0
      ? allLines.slice(-tailLines)
      : allLines;
  return { text: lines.join("\n"), lines };
}

/**
 * Capture live screen + scrollback of a remote Rex block:
 * - Uses native `block.method` (`format` with `format: "text", trim: true, unwrap: true`) when `sessionId` is known,
 * - Falls back cleanly to `rex -S <target> capture -b <blockId> --trim` when `sessionId` is unknown or `format` fails.
 */
export async function rexCaptureBlock(
  machine: Pick<RemoteMachineRecord, "user" | "host" | "port" | "identityFile"> & { alias?: string },
  blockId: string,
  opts: { tailLines?: number; timeoutMs?: number; sessionId?: string } = {},
  deps: RexDeps = {},
): Promise<RexCaptureResult> {
  const safeBlock = validateBlockId(blockId);
  const bin = deps.rexBin ?? REX_DEFAULT_BIN;
  const runRex = deps.runRex ?? defaultRunRex;
  const sshTarget = formatRexSshTarget(machine);
  const serverTarget = await resolveTargetForRexOp(machine, deps);
  const timeoutMs = opts.timeoutMs ?? deps.timeoutMs ?? 12_000;
  const sessionId = opts.sessionId?.trim() || getCachedRexPeersSession(serverTarget, deps);

  return await withRexIdentityFileEnv(machine, deps.env, async (env) => {
    if (sessionId) {
      const formatPayload = {
        session_id: sessionId,
        block_id: safeBlock,
        method: "format",
        args: { format: "text", trim: true, unwrap: true },
      };
      const fmtArgs = ["-S", serverTarget, "api", "call", "block.method", JSON.stringify(formatPayload)] as const;
      const fmtCmd = formatRexCommand(bin, fmtArgs);
      const fmtRes = await runRex(bin, fmtArgs, {
        timeoutMs,
        env,
        maxBuffer: 4 * 1024 * 1024,
      });
      if (fmtRes.exitCode === 0 && !fmtRes.notFound) {
        const parsed = parseFirstJsonObject(fmtRes.stdout);
        if (parsed && typeof parsed.content === "string") {
          const { text, lines } = sliceCapturedLines(parsed.content, opts.tailLines);
          return { ok: true, text, lines, command: fmtCmd };
        }
      }
      if (fmtRes.notFound) {
        return {
          ok: false,
          command: fmtCmd,
          exitCode: fmtRes.exitCode,
          stderr: fmtRes.stderr.trim(),
          error: formatRexFailureMessage({
            action: `capture (${safeBlock})`,
            target: sshTarget,
            command: fmtCmd,
            exitCode: fmtRes.exitCode,
            stderr: fmtRes.stderr.trim(),
            missing: "local",
          }),
        };
      }
      (deps.logger ?? defaultLog).debug?.("rex_capture_format_fallback", {
        target: serverTarget,
        blockId: safeBlock,
        exitCode: fmtRes.exitCode,
        stderr: fmtRes.stderr.trim().slice(0, 160),
      });
    }

    const args = ["-S", serverTarget, "capture", "-b", safeBlock, "--trim"];
    const displayCmd = formatRexCommand(bin, args);
    const res = await runRex(bin, args, {
      timeoutMs,
      env,
      maxBuffer: 4 * 1024 * 1024,
    });
    if (res.exitCode !== 0 || res.notFound) {
      return {
        ok: false,
        command: displayCmd,
        exitCode: res.exitCode,
        stderr: res.stderr.trim(),
        error: formatRexFailureMessage({
          action: `capture (${safeBlock})`,
          target: sshTarget,
          command: displayCmd,
          exitCode: res.exitCode,
          stderr: res.stderr.trim(),
          missing: res.notFound ? "local" : undefined,
        }),
      };
    }
    const { text, lines } = sliceCapturedLines(res.stdout, opts.tailLines);
    return { ok: true, text, lines, command: displayCmd };
  });
}

/**
 * Query live process & `last_exit` status of a remote Rex block:
 * - Uses native `block.method` (`process`) when `sessionId` is known (falling back to `rex block call -b <blockId> process`),
 * - Uses `rex -S <target> block call -b <blockId> process` when `sessionId` is not cached.
 */
export async function rexBlockProcessStatus(
  machine: Pick<RemoteMachineRecord, "user" | "host" | "port" | "identityFile"> & { alias?: string },
  blockId: string,
  deps: RexDeps & { sessionId?: string } = {},
): Promise<RexProcessStatus | RexProcessStatusError> {
  const safeBlock = validateBlockId(blockId);
  const bin = deps.rexBin ?? REX_DEFAULT_BIN;
  const runRex = deps.runRex ?? defaultRunRex;
  const sshTarget = formatRexSshTarget(machine);
  const serverTarget = await resolveTargetForRexOp(machine, deps);
  const timeoutMs = deps.timeoutMs ?? 10_000;
  const sessionId = deps.sessionId?.trim() || getCachedRexPeersSession(serverTarget, deps);

  const { res, displayCmd } = await withRexIdentityFileEnv(machine, deps.env, async (env) => {
    if (sessionId) {
      const payload = {
        session_id: sessionId,
        block_id: safeBlock,
        method: "process",
        args: {},
      };
      const apiArgs = ["-S", serverTarget, "api", "call", "block.method", JSON.stringify(payload)] as const;
      const apiCmd = formatRexCommand(bin, apiArgs);
      const apiRes = await runRex(bin, apiArgs, { timeoutMs, env });
      if (apiRes.exitCode === 0 || apiRes.notFound || !/\b(?:not_found|session_not_found)\b/i.test(apiRes.stderr)) {
        return { res: apiRes, displayCmd: apiCmd };
      }
    }
    const cliArgs = ["-S", serverTarget, "block", "call", "-b", safeBlock, "process"];
    const cliCmd = formatRexCommand(bin, cliArgs);
    const cliRes = await runRex(bin, cliArgs, { timeoutMs, env });
    return { res: cliRes, displayCmd: cliCmd };
  });

  if (res.exitCode !== 0 || res.notFound) {
    return {
      ok: false,
      command: displayCmd,
      exitCode: res.exitCode,
      stderr: res.stderr.trim(),
      error: formatRexFailureMessage({
        action: `block call process (${safeBlock})`,
        target: sshTarget,
        command: displayCmd,
        exitCode: res.exitCode,
        stderr: res.stderr.trim(),
        missing: res.notFound ? "local" : undefined,
      }),
    };
  }
  const parsed = parseFirstJsonObject(res.stdout);
  if (!parsed) {
    const stderr = `Invalid JSON from rex block call process: ${res.stdout.trim().slice(0, 200) || "(empty output)"}`;
    return {
      ok: false,
      command: displayCmd,
      exitCode: 1,
      stderr,
      error: formatRexFailureMessage({
        action: `block call process (${safeBlock})`,
        target: sshTarget,
        command: displayCmd,
        exitCode: 1,
        stderr,
      }),
    };
  }
  const rawLastExitField = parsed.last_exit ?? parsed.lastExit;
  const lastExitObj =
    rawLastExitField && typeof rawLastExitField === "object" && !Array.isArray(rawLastExitField)
      ? (rawLastExitField as Record<string, unknown>)
      : null;
  const rawLastExit = lastExitObj
    ? (lastExitObj.exit_code ?? lastExitObj.exitCode ?? lastExitObj.code)
    : (rawLastExitField ?? parsed.exit_code ?? parsed.exitCode);
  const lastExit = typeof rawLastExit === "number" && Number.isFinite(rawLastExit) ? rawLastExit : null;
  const childObj =
    parsed.child && typeof parsed.child === "object" && !Array.isArray(parsed.child)
      ? (parsed.child as Record<string, unknown>)
      : null;
  const fgObj =
    parsed.foreground && typeof parsed.foreground === "object" && !Array.isArray(parsed.foreground)
      ? (parsed.foreground as Record<string, unknown>)
      : null;
  const rawPid = childObj?.pid ?? fgObj?.pid ?? parsed.pid ?? parsed.child_pid;
  const pid = typeof rawPid === "number" && Number.isInteger(rawPid) && rawPid > 0 ? rawPid : null;
  const hasLastExit = rawLastExitField !== undefined && rawLastExitField !== null;
  const running =
    typeof parsed.running === "boolean"
      ? parsed.running
      : typeof parsed.alive === "boolean"
        ? parsed.alive
        : !hasLastExit && lastExit === null;
  return {
    ok: true,
    running,
    lastExit,
    pid,
    raw: parsed,
    command: displayCmd,
  };
}

/**
 * Cleanly tear down a remote Rex block:
 * 1. Sends `rex -S <target> send-key -b <blockId> ctrl+c` (unless `sendCtrlC: false`)
 * 2. Closes the block via native `api call block.close` (when `sessionId` is known, falling back to `rex block close`)
 */
export async function rexCloseBlock(
  machine: Pick<RemoteMachineRecord, "user" | "host" | "port" | "identityFile"> & { alias?: string },
  blockId: string,
  opts: { sendCtrlC?: boolean; ctrlCDelayMs?: number; sessionId?: string } = {},
  deps: RexDeps = {},
): Promise<RexCloseResult> {
  const safeBlock = validateBlockId(blockId);
  const bin = deps.rexBin ?? REX_DEFAULT_BIN;
  const runRex = deps.runRex ?? defaultRunRex;
  const sshTarget = formatRexSshTarget(machine);
  const serverTarget = await resolveTargetForRexOp(machine, deps);
  const sessionId = opts.sessionId?.trim() || getCachedRexPeersSession(serverTarget, deps);
  let ctrlCSent = false;

  return await withRexIdentityFileEnv(machine, deps.env, async (env) => {
    if (opts.sendCtrlC !== false) {
      const keyArgs = ["-S", serverTarget, "send-key", "-b", safeBlock, "ctrl+c"];
      const keyRes = await runRex(bin, keyArgs, { timeoutMs: deps.timeoutMs ?? 8_000, env });
      ctrlCSent = keyRes.exitCode === 0 && !keyRes.notFound;
      if (ctrlCSent && (opts.ctrlCDelayMs ?? 0) > 0) {
        await new Promise((r) => setTimeout(r, opts.ctrlCDelayMs));
      }
    }

    let closeRes: RexExecResult;
    let closeCmd: string;
    if (sessionId) {
      const apiArgs = [
        "-S",
        serverTarget,
        "api",
        "call",
        "block.close",
        JSON.stringify({ session_id: sessionId, block_id: safeBlock }),
      ] as const;
      closeCmd = formatRexCommand(bin, apiArgs);
      closeRes = await runRex(bin, apiArgs, { timeoutMs: deps.timeoutMs ?? 10_000, env });
      if (
        closeRes.exitCode !== 0 &&
        !closeRes.notFound &&
        /\b(?:not_found|session_not_found)\b/i.test(closeRes.stderr)
      ) {
        const cliArgs = ["-S", serverTarget, "block", "close", safeBlock];
        closeCmd = formatRexCommand(bin, cliArgs);
        closeRes = await runRex(bin, cliArgs, { timeoutMs: deps.timeoutMs ?? 10_000, env });
      }
    } else {
      const cliArgs = ["-S", serverTarget, "block", "close", safeBlock];
      closeCmd = formatRexCommand(bin, cliArgs);
      closeRes = await runRex(bin, cliArgs, { timeoutMs: deps.timeoutMs ?? 10_000, env });
    }

    if (closeRes.exitCode !== 0 || closeRes.notFound) {
      return {
        ok: false,
        ctrlCSent,
        command: closeCmd,
        exitCode: closeRes.exitCode,
        stderr: closeRes.stderr.trim(),
        error: formatRexFailureMessage({
          action: `block close (${safeBlock})`,
          target: sshTarget,
          command: closeCmd,
          exitCode: closeRes.exitCode,
          stderr: closeRes.stderr.trim(),
          missing: closeRes.notFound ? "local" : undefined,
        }),
      };
    }
    (deps.logger ?? defaultLog).info?.("rex_block_closed", { target: serverTarget, blockId: safeBlock, ctrlCSent });
    return {
      ok: true,
      ctrlCSent,
      command: closeCmd,
      exitCode: 0,
      stderr: "",
    };
  });
}

/**
 * Copy files or directories to a remote machine via `rex -S <target> cp [-r] <local...> :<remoteDest>`.
 * Preserves POSIX file modes (including `0o600` for secret/config files) without placing contents in argv or `--env`.
 */
export async function rexCopyToRemote(
  machine: Pick<RemoteMachineRecord, "user" | "host" | "port" | "identityFile"> & { alias?: string },
  localPaths: readonly string[],
  remoteDest: string,
  opts: { recursive?: boolean; timeoutMs?: number } = {},
  deps: RexDeps = {},
): Promise<{ ok: true; command: string } | { ok: false; command: string; exitCode: number; stderr: string; error: string }> {
  if (!Array.isArray(localPaths) || localPaths.length === 0) {
    throw new Error("rexCopyToRemote requires at least one local source path");
  }
  const dest = remoteDest.trim();
  if (!dest || CONTROL_CHAR_RE.test(dest) || dest.startsWith("-")) {
    throw new Error(`Invalid remote destination for rex cp: "${remoteDest}"`);
  }
  const bin = deps.rexBin ?? REX_DEFAULT_BIN;
  const runRex = deps.runRex ?? defaultRunRex;
  const sshTarget = formatRexSshTarget(machine);
  const serverTarget = await resolveTargetForRexOp(machine, deps);
  const remoteArg = dest.startsWith(":") ? dest : `:${dest}`;
  const args = ["-S", serverTarget, "cp", ...(opts.recursive ? ["-r"] : []), ...localPaths, remoteArg];
  const displayCmd = formatRexCommand(bin, args);

  const res = await withRexIdentityFileEnv(machine, deps.env, (env) =>
    runRex(bin, args, {
      timeoutMs: opts.timeoutMs ?? deps.timeoutMs ?? 60_000,
      env,
    }),
  );
  if (res.exitCode !== 0 || res.notFound) {
    return {
      ok: false,
      command: displayCmd,
      exitCode: res.exitCode,
      stderr: res.stderr.trim(),
      error: formatRexFailureMessage({
        action: "cp",
        target: sshTarget,
        command: displayCmd,
        exitCode: res.exitCode,
        stderr: res.stderr.trim(),
        missing: res.notFound ? "local" : undefined,
      }),
    };
  }
  return { ok: true, command: displayCmd };
}

/**
 * Run a one-shot POSIX `/bin/sh` script on a remote machine via a **detached** Rex block:
 * 1. Creates a detached block in the 0-window `pi-peers` session via `session.new_block` and waits via `rex wait` + `block.method process`
 * 2. Captures output via `block.method format` (with `rex capture` fallback), failing loud if capture fails
 * 3. Closes the ephemeral detached block via `block.close` (zero tabs or windows ever opened)
 */
export async function rexExecScript(
  machine: Pick<RemoteMachineRecord, "user" | "host" | "port" | "identityFile"> & { alias?: string },
  script: string,
  opts: { label?: string; timeoutMs?: number; captureOutput?: boolean; idempotencyKey?: string } = {},
  deps: RexDeps = {},
): Promise<
  | { ok: true; stdout: string; command: string; blockId: string }
  | { ok: false; stdout: string; stderr: string; exitCode: number; command: string; error: string }
> {
  const sshTarget = formatRexSshTarget(machine);
  const runRes = await rexRunBlock(
    machine,
    ["/bin/sh", "-c", script],
    {
      focus: false,
      keepOpen: true,
      wait: true,
      label: opts.label,
      shell: "none",
      timeoutMs: opts.timeoutMs,
      idempotencyKey: opts.idempotencyKey,
    },
    deps,
  );
  const rawBlockId = runRes.ok ? runRes.blockId : (runRes.blockId ?? "");
  const blockId = SAFE_BLOCK_ID_RE.test(rawBlockId) ? rawBlockId : "";
  const sessionId = runRes.sessionId ?? undefined;

  let capturedText = "";
  let captureError: { exitCode: number; stderr: string; error: string } | null = null;
  try {
    if (blockId && opts.captureOutput !== false) {
      const cap = await rexCaptureBlock(machine, blockId, { timeoutMs: 10_000, sessionId }, deps);
      if (cap.ok) {
        capturedText = cap.text;
      } else {
        captureError = { exitCode: cap.exitCode, stderr: cap.stderr, error: cap.error };
      }
    }
  } finally {
    if (blockId) {
      // A cancelled script is still running: ctrl+c lets its own traps clean up.
      await rexCloseBlock(machine, blockId, { sendCtrlC: deps.signal?.aborted === true, sessionId }, deps).catch(() => {});
    }
  }

  if (!runRes.ok) {
    const stderrDetail = runRes.stderr.trim() || capturedText.trim();
    return {
      ok: false,
      stdout: capturedText,
      stderr: stderrDetail,
      exitCode: runRes.exitCode,
      command: runRes.command,
      error: formatRexFailureMessage({
        action: opts.label ? `exec (${opts.label})` : "exec",
        target: sshTarget,
        command: runRes.command,
        exitCode: runRes.exitCode,
        stderr: stderrDetail,
      }),
    };
  }

  if (!blockId) {
    const detail = `Missing or invalid block_id in rex session.new_block output`;
    return {
      ok: false,
      stdout: "",
      stderr: detail,
      exitCode: 1,
      command: runRes.command,
      error: formatRexFailureMessage({
        action: opts.label ? `exec (${opts.label})` : "exec",
        target: sshTarget,
        command: runRes.command,
        exitCode: 1,
        stderr: detail,
      }),
    };
  }

  if (captureError) {
    return {
      ok: false,
      stdout: "",
      stderr: captureError.stderr,
      exitCode: captureError.exitCode,
      command: runRes.command,
      error: captureError.error,
    };
  }

  return { ok: true, stdout: capturedText, command: runRes.command, blockId };
}

// ── Rex Reverse Hub Tunnel (`rex forward share`) ────────────────────

export interface StartRexForwardOptions {
  /** Bind address on remote server (default `"*"` for Podman containers). */
  bindAddress?: string;
  /** Local hub host on this machine (default `"127.0.0.1"`). */
  localHubHost?: string;
  /**
   * Required when exposing to non-loopback remote interfaces (`--bind '*'`) or whenever a per-peer
   * bearer token is minted: places a local scoped proxy (`createScopedRexHubProxy`) in front of
   * `pi-ws-server` so ONLY `GET /api/health` and authenticated `WS /ws/peer` (with this exact token)
   * can traverse the Rex tunnel — blocking `/api/machines`, `/api/tokens`, `/api/sessions`, `/ws/client`.
   */
  allowedBearerToken?: string;
  /** Optional constant-time verifier (alternative to raw `allowedBearerToken` when recreating forwards on hub restart). */
  verifyBearerToken?: (rawToken: string) => boolean;
  /** Optional callback fired when a running forward process exits unexpectedly after setup. */
  onExit?: (code: number | null) => void;
  timeoutMs?: number;
  /** Injectable process spawner for unit tests. */
  spawnForward?: (
    bin: string,
    args: readonly string[],
    env?: NodeJS.ProcessEnv,
  ) => Pick<ChildProcess, "stdout" | "stderr" | "kill" | "on">;
}

/**
 * Open a reverse hub tunnel on a remote Rex server via:
 *   `rex -S ssh://<target> forward share --session <pi-peers> --bind <bindAddress> http://127.0.0.1:<port>`
 *
 * The session is always named: Rex refuses to pick one when the machine has several (#2106).
 *
 * When `opts.allowedBearerToken` is supplied (required for `--bind '*'`), fronts the local
 * `pi-ws-server` with `createScopedRexHubProxy` so remote network clients can NEVER gain
 * unauthenticated loopback access to hub admin/control-plane routes.
 */
export async function startRexForwardShare(
  machine: Pick<RemoteMachineRecord, "user" | "host" | "port" | "backend" | "identityFile"> & { alias?: string },
  localHubPort: number,
  opts: StartRexForwardOptions = {},
  deps: RexDeps = {},
): Promise<RexForwardHandle> {
  if (!Number.isInteger(localHubPort) || localHubPort < 1 || localHubPort > 65535) {
    throw new Error(`Invalid local hub port for rex forward share: ${localHubPort}`);
  }
  if ((machine.backend as unknown) !== "podman") {
    throw new Error(formatUnsupportedRemoteBackendError(machine.alias ?? machine.host, machine.backend));
  }
  const bin = deps.rexBin ?? REX_DEFAULT_BIN;
  const sshTarget = formatRexSshTarget(machine);
  const serverTarget = await resolveTargetForRexOp(machine, deps);
  const bindAddress = opts.bindAddress ?? "*";
  const localHost = opts.localHubHost ?? "127.0.0.1";
  const bearerToken = typeof opts.allowedBearerToken === "string" ? opts.allowedBearerToken.trim() : "";
  const verifyBearerToken = typeof opts.verifyBearerToken === "function" ? opts.verifyBearerToken : null;

  if (bindAddress !== "127.0.0.1" && !bearerToken && !verifyBearerToken && !opts.spawnForward) {
    throw new Error(
      `Refusing to start rex forward share with --bind ${bindAddress} without allowedBearerToken or verifyBearerToken (would expose loopback pi-ws-server without auth).`,
    );
  }

  // Forwards are also reopened long after the first one, so the cached session may be gone.
  const session = await ensureRexPeersSession(machine, { ...deps, skipCache: true });
  if (!session.ok) throw new Error(session.error);

  let scopedProxy: ScopedRexHubProxyHandle | null = null;
  let forwardTargetPort = localHubPort;
  if (bearerToken || verifyBearerToken) {
    scopedProxy = await createScopedRexHubProxy({
      targetHost: localHost,
      targetPort: localHubPort,
      ...(bearerToken ? { allowedBearerToken: bearerToken } : {}),
      ...(verifyBearerToken ? { verifyBearerToken } : {}),
    });
    forwardTargetPort = scopedProxy.port;
  }

  const forwardTargetHost = scopedProxy ? "127.0.0.1" : localHost;
  const formattedForwardHost = forwardTargetHost.includes(":") ? `[${forwardTargetHost}]` : forwardTargetHost;
  const localUrl = `http://${formattedForwardHost}:${forwardTargetPort}`;
  const args = ["-S", serverTarget, "forward", "share", "--session", session.sessionId, "--bind", bindAddress, localUrl];
  const displayCmd = formatRexCommand(bin, args);
  const timeoutMs = opts.timeoutMs ?? deps.timeoutMs ?? 15_000;
  const idShim = createRexIdentityFileEnv(machine, deps.env);

  return new Promise<RexForwardHandle>((resolve, reject) => {
    const child = opts.spawnForward
      ? opts.spawnForward(bin, args, idShim.env)
      : spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"], env: idShim.env });

    let stdoutBuf = "";
    let stderrBuf = "";
    let settled = false;
    let closedByCaller = false;

    const cleanup = () => {
      closedByCaller = true;
      try {
        child.kill("SIGTERM");
      } catch {
        /* ignore */
      }
      scopedProxy?.close();
      idShim.cleanup();
    };

    const fail = (exitCode: number, stderr: string, missing?: RexMissingEnd) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      reject(
        new Error(
          formatRexFailureMessage({
            action: "forward share",
            target: sshTarget,
            command: displayCmd,
            exitCode,
            stderr,
            missing,
          }),
        ),
      );
    };

    const timer = setTimeout(() => {
      fail(124, stderrBuf.trim() || `Timed out after ${timeoutMs}ms waiting for rex forward share URL`);
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();

    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      stdoutBuf += String(chunk);
      const urlMatch = /https?:\/\/[^\s]+/i.exec(stdoutBuf);
      if (!urlMatch) return;
      let parsed: URL;
      try {
        parsed = new URL(urlMatch[0]);
      } catch {
        return;
      }
      const fwdPort = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
      const fwdHost = parsed.hostname.replace(/^\[|\]$/g, "");
      const wsProto = parsed.protocol === "https:" ? "wss:" : "ws:";
      const hostFmt = fwdHost.includes(":") ? `[${fwdHost}]` : fwdHost;
      const authority = `${hostFmt}:${fwdPort}`;
      settled = true;
      clearTimeout(timer);
      (deps.logger ?? defaultLog).info?.("rex_forward_share_ready", {
        target: serverTarget,
        sharedUrl: parsed.origin,
        bindAddress,
      });
      resolve({
        sharedUrl: parsed.origin,
        host: fwdHost,
        port: fwdPort,
        wsPeerUrl: `${wsProto}//${authority}/ws/peer`,
        probeUrl: `${parsed.protocol}//${authority}/api/health`,
        containerWsPeerUrl: `${wsProto}//host.containers.internal:${fwdPort}/ws/peer`,
        containerProbeUrl: `${parsed.protocol}//host.containers.internal:${fwdPort}/api/health`,
        command: displayCmd,
        close: cleanup,
      });
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderrBuf += String(chunk);
    });

    child.on("error", (err: NodeJS.ErrnoException) => {
      const isNotFound = err?.code === "ENOENT";
      fail(isNotFound ? 127 : 1, err instanceof Error ? err.message : String(err), isNotFound ? "local" : undefined);
    });

    child.on("close", (code: number | null) => {
      if (!settled) {
        fail(code ?? 1, stderrBuf.trim() || "rex forward share exited before printing a forwarded URL");
        return;
      }
      scopedProxy?.close();
      idShim.cleanup();
      if (!closedByCaller) {
        (deps.logger ?? defaultLog).warn?.("rex_forward_share_exited", { target: sshTarget, code });
        try {
          opts.onExit?.(code);
        } catch {
          /* ignore */
        }
      }
    });
  });
}

// ── Live Rex Attach Plan (`rex split` / `rex window new` / `rex -S ...` — ZERO SSH fallback) ──

/** Build a pure Rex interactive shell command for a remote machine (`rex -S ssh://<target> run --focus=true -- /bin/sh -l`). */
export function buildRexMachineConnectCommand(
  machine: Pick<RemoteMachineRecord, "user" | "host" | "port">,
): string {
  const target = formatRexSshTarget(machine);
  return formatRexCommand(REX_DEFAULT_BIN, ["-S", target, "run", "--focus=true", "--", "/bin/sh", "-l"]);
}

export interface BuildRexAttachPlanOptions extends BuildRemoteAttachOptions {
  /** `"split"` (default when `rexBlock` / `$REX_BLOCK` is set) or `"window"` (`rex window new`). */
  preferMode?: "split" | "window";
  /** Explicit caller `REX_BLOCK` ID (takes precedence over `env.REX_BLOCK`; pass `null` to disable split/window). */
  rexBlock?: string | null;
  /** Omit local `$REX_BLOCK` targeting when rendering for remote callers. */
  remoteCaller?: boolean;
  /** Optional env override (defaults to `process.env` only when `rexBlock` is omitted). */
  env?: NodeJS.ProcessEnv;
}

/**
 * Build a pure Rex interactive Attach plan for a remote peer (ZERO SSH fallback):
 * - When running inside Rex (`opts.rexBlock` or `$REX_BLOCK` is set and caller is local): uses
 *   `rex split -b "$REX_BLOCK" -- rex -S ssh://<target> run --focus=true -- ...`
 *   (or `rex window new -- rex -S ssh://<target> run --focus=true -- ...` when `preferMode === "window"`).
 * - When `$REX_BLOCK` is absent (or remote caller): returns `mode: "rex_remote"` with the
 *   copyable `rex -S ssh://<target> run --focus=true -- ...` command — NEVER falls back to raw `ssh -t`.
 */
export function buildRexAttachPlan(
  machine: Pick<RemoteMachineRecord, "host" | "port" | "user" | "backend"> & { alias?: string },
  opts: BuildRexAttachPlanOptions = {},
): RexAttachPlan {
  if ((machine.backend as unknown) !== "podman") {
    throw new Error(formatUnsupportedRemoteBackendError(machine.alias ?? machine.host, machine.backend));
  }
  const target = formatRexSshTarget(machine);
  const remoteRexArgs: string[] = ["-S", target, "run", "--focus=true"];

  const container = (opts.containerName ?? "").trim();
  if (!container || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(container)) {
    throw new Error(`Invalid container name for podman Rex attach: "${opts.containerName ?? ""}"`);
  }
  remoteRexArgs.push("--", "podman", "exec", "-it", container, "bash");
  assertNoRexSecretEnvFlags(remoteRexArgs);
  const rexRemoteCommand = formatRexCommand(REX_DEFAULT_BIN, remoteRexArgs);

  let rawRexBlock = "";
  if (!opts.remoteCaller) {
    if (opts.rexBlock !== undefined) {
      rawRexBlock = typeof opts.rexBlock === "string" ? opts.rexBlock.trim() : "";
    } else {
      const env = opts.env ?? process.env;
      rawRexBlock = typeof env.REX_BLOCK === "string" ? env.REX_BLOCK.trim() : "";
    }
  }
  const rexBlock = rawRexBlock && SAFE_BLOCK_ID_RE.test(rawRexBlock) ? rawRexBlock : null;

  if (!rexBlock) {
    return {
      mode: "rex_remote",
      inRex: false,
      rexBlock: null,
      command: rexRemoteCommand,
      args: remoteRexArgs,
      rexRemoteCommand,
    };
  }

  const mode = opts.preferMode === "window" ? "rex_window" : "rex_split";
  const args =
    mode === "rex_window"
      ? ["window", "new", "--", REX_DEFAULT_BIN, ...remoteRexArgs]
      : ["split", "-b", rexBlock, "--", REX_DEFAULT_BIN, ...remoteRexArgs];
  assertNoRexSecretEnvFlags(args);

  return {
    mode,
    inRex: true,
    rexBlock,
    command: formatRexCommand(REX_DEFAULT_BIN, args),
    args,
    rexRemoteCommand,
  };
}

/** Execute a live Rex tab/split attach plan when `$REX_BLOCK` is present. Fails loud on error (zero SSH fallback). */
export async function executeRexAttach(
  plan: RexAttachPlan,
  deps: RexDeps = {},
): Promise<{ ok: true; command: string } | { ok: false; command: string; exitCode: number; stderr: string; error: string }> {
  if (!plan.inRex || plan.mode === "rex_remote") {
    return {
      ok: false,
      command: plan.rexRemoteCommand,
      exitCode: 1,
      stderr: "Not running inside a Rex terminal ($REX_BLOCK is unset).",
      error: [
        "Cannot open a live Rex split/tab: not running inside a Rex terminal ($REX_BLOCK is unset).",
        `Run via Rex CLI directly:\n  ${plan.rexRemoteCommand}`,
      ].join("\n"),
    };
  }
  const bin = deps.rexBin ?? REX_DEFAULT_BIN;
  const runRex = deps.runRex ?? defaultRunRex;
  const res = await runRex(bin, plan.args, { timeoutMs: deps.timeoutMs ?? 12_000, env: deps.env });
  if (res.exitCode !== 0 || res.notFound) {
    return {
      ok: false,
      command: plan.command,
      exitCode: res.exitCode,
      stderr: res.stderr.trim(),
      error: formatRexFailureMessage({
        action: `attach (${plan.mode})`,
        command: plan.command,
        exitCode: res.exitCode,
        stderr: res.stderr.trim(),
        missing: res.notFound ? "local" : undefined,
      }),
    };
  }
  return { ok: true, command: plan.command };
}

// ── Rex Preflight Probe & Hub Config Provisioning ───────────────────

function parseKeyValues(stdout: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    map.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
  }
  return map;
}

function buildRexRemoteProbeScript(
  hubProbeUrl: string,
  podmanImage: string,
  skipDirectHubCheck: boolean,
): string {
  const quotedUrl = shellQuotePosix(hubProbeUrl);
  const quotedImage = shellQuotePosix(podmanImage);
  const backendLines = [
    'printf "PODMAN_VER=%s\\n" "$(podman --version 2>/dev/null | head -n 1 || true)"',
    `if command -v podman >/dev/null 2>&1 && podman image exists ${quotedImage} >/dev/null 2>&1; then printf "PODMAN_IMAGE_OK=1\\n"; else printf "PODMAN_IMAGE_OK=0\\n"; fi`,
    'if command -v podman >/dev/null 2>&1; then printf "REMOTE_IMAGES=%s\\n" "$(podman images --format \'{{.Repository}}:{{.Tag}}\' localhost/pi-peer 2>/dev/null | tr \'\\r\\n\' \',\' | sed \'s/,$//\')"; fi',
  ];

  const reverseProbe = skipDirectHubCheck
    ? ['printf "HUB_RC=0\\n"', 'printf "HUB_BODY={\\"ok\\":true,\\"via\\":\\"rex_forward\\"}\\n"']
    : [
        `HUB_URL=${quotedUrl}`,
        'HUB_BODY=""',
        "HUB_RC=1",
        'if command -v curl >/dev/null 2>&1; then HUB_BODY=$(curl -fsS --max-time 5 "$HUB_URL" 2>/dev/null) && HUB_RC=0 || HUB_RC=$?;',
        'elif command -v wget >/dev/null 2>&1; then HUB_BODY=$(wget -qO- -T 5 "$HUB_URL" 2>/dev/null) && HUB_RC=0 || HUB_RC=$?;',
        'elif command -v node >/dev/null 2>&1; then HUB_BODY=$(node -e "fetch(process.argv[1],{signal:AbortSignal.timeout(5000)}).then(r=>r.ok?r.text():Promise.reject(r.status)).then(t=>process.stdout.write(t)).catch(()=>process.exit(1))" "$HUB_URL" 2>/dev/null) && HUB_RC=0 || HUB_RC=$?;',
        "else HUB_RC=127; fi",
        'HUB_ONE_LINE=$(printf "%s" "$HUB_BODY" | tr "\\r\\n" "  " | cut -c1-1024)',
        'printf "HUB_RC=%s\\n" "$HUB_RC"',
        'printf "HUB_BODY=%s\\n" "$HUB_ONE_LINE"',
      ];

  return ['printf "REX_OK=1\\n"', ...backendLines, ...reverseProbe].join("\n");
}

/**
 * Run bidirectional remote machine preflight strictly over Rex (NEVER falls back to SSH):
 * 1. Rejects non-Podman backends fail-closed (remote machines require Podman).
 * 2. Verifies BOTH local `rex` CLI and remote `rex server` (`whoami --json`).
 * 3. Verifies remote `podman` and content-hashed `localhost/pi-peer:<hash>` image (zero host Node/Pi/Git checks).
 * 4. Verifies reverse hub connectivity (allowing loopback hub via Rex `forward share` reverse tunneling).
 */
export async function probeRemoteMachineViaRex(
  machine: RemoteMachineRecord,
  hubProbeUrl: string,
  deps: RexDeps & { minPiVersion?: string; podmanImage?: string } = {},
): Promise<RemoteMachineProbeResult> {
  const startedAt = Date.now();
  const podmanImage = (deps.podmanImage || "").trim();
  const versions: RemoteMachineProbeVersions = {};
  const errors: string[] = [];

  if ((machine.backend as unknown) !== "podman") {
    return {
      ok: false,
      alias: machine.alias,
      backend: "podman",
      rexOk: false,
      backendOk: false,
      reverseHubOk: false,
      hubProbeUrl,
      versions,
      errors: [formatUnsupportedRemoteBackendError(machine.alias, machine.backend)],
      latencyMs: Date.now() - startedAt,
    };
  }

  const bothEnds = await probeRexBothEnds(machine, deps);
  if (!bothEnds.ok) {
    return {
      ok: false,
      alias: machine.alias,
      backend: "podman",
      rexStatus: bothEnds,
      rexOk: false,
      backendOk: false,
      reverseHubOk: false,
      hubProbeUrl,
      versions,
      errors: [bothEnds.error ?? "Rex both-ends probe failed"],
      latencyMs: Date.now() - startedAt,
    };
  }

  if (!podmanImage) {
    return {
      ok: false,
      alias: machine.alias,
      backend: "podman",
      rexStatus: bothEnds,
      rexOk: true,
      backendOk: false,
      reverseHubOk: false,
      hubProbeUrl,
      versions,
      errors: [
        `Target Podman image tag (localhost/pi-peer:<hash>) is required for Rex probe on "${machine.alias}" (never falls back to localhost/pi-peer:latest).`,
      ],
      latencyMs: Date.now() - startedAt,
    };
  }

  let isLoopbackHub = false;
  try {
    const parsed = new URL(hubProbeUrl);
    isLoopbackHub = isLoopbackBindAddress(parsed.hostname.replace(/^\[|\]$/g, ""));
  } catch {
    isLoopbackHub = false;
  }

  const probeScript = buildRexRemoteProbeScript(hubProbeUrl, podmanImage, isLoopbackHub);
  const execRes = await rexExecScript(machine, probeScript, { label: `probe-${machine.alias}` }, deps);
  if (!execRes.ok) {
    errors.push(execRes.error);
    return {
      ok: false,
      alias: machine.alias,
      backend: "podman",
      rexStatus: bothEnds,
      rexOk: true,
      backendOk: false,
      reverseHubOk: false,
      hubProbeUrl,
      versions,
      errors,
      latencyMs: Date.now() - startedAt,
    };
  }

  const kv = parseKeyValues(execRes.stdout);
  let backendOk = true;
  const podmanVer = kv.get("PODMAN_VER") || null;
  versions.podman = podmanVer;
  if (!podmanVer) {
    backendOk = false;
    errors.push(`Remote machine "${machine.alias}" (podman backend): "podman" was not found on PATH.`);
  } else if (kv.get("PODMAN_IMAGE_OK") !== "1") {
    backendOk = false;
    errors.push(`Remote machine "${machine.alias}" (podman backend): image "${podmanImage}" not found.`);
  }

  const hubRc = Number(kv.get("HUB_RC") ?? "1");
  const hubBody = kv.get("HUB_BODY") ?? "";
  let reverseHubOk = false;
  if (isLoopbackHub) {
    reverseHubOk = true;
  } else if (hubRc === 0 && hubBody.includes('"ok"')) {
    reverseHubOk = true;
  } else {
    errors.push(
      `Direct reverse hub probe from "${machine.alias}" to ${hubProbeUrl} failed (rc=${hubRc}); peer spawns automatically fall back to a scoped \`rex forward share\` reverse tunnel.`,
    );
  }

  const remoteImagesRaw = kv.get("REMOTE_IMAGES") ?? "";
  const remoteImages = remoteImagesRaw
    ? parsePeerImageLines(remoteImagesRaw.replaceAll(",", "\n"))
    : undefined;

  return {
    ok: backendOk && reverseHubOk && errors.length === 0,
    alias: machine.alias,
    backend: "podman",
    rexStatus: bothEnds,
    targetImage: podmanImage,
    imagePresent: kv.get("PODMAN_IMAGE_OK") === "1",
    ...(remoteImages ? { remoteImages } : {}),
    rexOk: true,
    backendOk,
    reverseHubOk,
    hubProbeUrl,
    versions,
    errors,
    latencyMs: Date.now() - startedAt,
  };
}

// ── Rex-Only Native Remote Podman Image Build (#1930, #1928) ────────

export interface SyncRemotePodmanImageViaRexDeps extends RexDeps {
  targetImage?: string;
  baseImage?: string;
  piVersion?: string;
  minPiVersion?: string;
  packageRoot?: string;
  skipRemoteCheck?: boolean;
  remoteBuildTimeoutMs?: number;
  resolveTargetImage?: () => Promise<TargetPeerImage>;
}

const DEFAULT_REX_REMOTE_BUILD_TIMEOUT_MS = 20 * 60_000;

/**
 * Ensure the content-hashed `localhost/pi-peer:<hash>` Podman image exists on a remote host
 * strictly via Rex (`rex cp` minimal build context + `rex run` native `podman build`).
 * Zero `:latest` fallback and zero raw `ssh` binary calls.
 */
export async function syncRemotePodmanImageViaRex(
  machine: RemoteMachineRecord,
  deps: SyncRemotePodmanImageViaRexDeps = {},
): Promise<SyncRemotePodmanImageResult> {
  const startedAt = Date.now();
  const logger = deps.logger ?? defaultLog;

  if ((machine.backend as unknown) !== "podman") {
    return {
      ok: false,
      alias: machine.alias,
      targetImage: null,
      error: formatUnsupportedRemoteBackendError(machine.alias, machine.backend),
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

  const bothEnds = await probeRexBothEnds(machine, deps);
  if (!bothEnds.ok) {
    return {
      ok: false,
      alias: machine.alias,
      targetImage: explicitTag ?? null,
      command: bothEnds.command,
      exitCode: bothEnds.exitCode,
      stderr: bothEnds.stderr,
      error: bothEnds.error ?? "Rex both-ends check failed",
      durationMs: Date.now() - startedAt,
    };
  }

  let resolvedTarget: TargetPeerImage | null = null;
  const ensureTarget = async (): Promise<TargetPeerImage> => {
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

  let target: TargetPeerImage;
  try {
    target = await ensureTarget();
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      alias: machine.alias,
      targetImage: explicitTag ?? null,
      error: `Failed to resolve content-hashed Podman peer image: ${msg}`,
      durationMs: Date.now() - startedAt,
    };
  }

  const quotedTag = shellQuotePosix(target.tag);
  if (!deps.skipRemoteCheck) {
    const checkRes = await rexExecScript(
      machine,
      `if podman image exists ${quotedTag} >/dev/null 2>&1; then printf "IMAGE_EXISTS=1\\n"; else printf "IMAGE_EXISTS=0\\n"; fi`,
      { label: `img-check-${machine.alias}`, timeoutMs: deps.timeoutMs ?? DEFAULT_REX_TIMEOUT_MS },
      deps,
    );
    if (!checkRes.ok) {
      return {
        ok: false,
        alias: machine.alias,
        targetImage: target.tag,
        command: checkRes.command,
        exitCode: checkRes.exitCode,
        stderr: checkRes.stderr,
        error: checkRes.error,
        durationMs: Date.now() - startedAt,
      };
    }
    if (parseKeyValues(checkRes.stdout).get("IMAGE_EXISTS") === "1") {
      logger.info?.("remote_podman_image_sync_already_present_rex", {
        alias: machine.alias,
        targetImage: target.tag,
      });
      return {
        ok: true,
        alias: machine.alias,
        targetImage: target.tag,
        method: "already_present",
        durationMs: Date.now() - startedAt,
      };
    }
  }

  const stageParent = fs.mkdtempSync(path.join(os.tmpdir(), "pi-rex-podman-ctx-"));
  const nonce = crypto.randomBytes(6).toString("hex");
  const buildDirName = `.pi-rex-podman-build-${nonce}`;
  const stageDir = path.join(stageParent, buildDirName);
  fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });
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

    const cpRes = await rexCopyToRemote(machine, [stageDir], ".", { recursive: true, timeoutMs: 60_000 }, deps);
    if (!cpRes.ok) {
      return {
        ok: false,
        alias: machine.alias,
        targetImage: target.tag,
        method: "remote_build",
        command: cpRes.command,
        exitCode: cpRes.exitCode,
        stderr: cpRes.stderr,
        error: cpRes.error,
        durationMs: Date.now() - startedAt,
      };
    }

    const quotedBase = shellQuotePosix(target.baseImage);
    const quotedPiVer = shellQuotePosix(target.piVersion);
    const buildScript = [
      "set -eu",
      `BUILD_DIR="$HOME/${buildDirName}"`,
      'trap \'rm -rf -- "$BUILD_DIR"\' EXIT INT TERM',
      'cd "$BUILD_DIR"',
      `podman build --format docker -t ${quotedTag} -f Containerfile.peer --build-arg BASE_IMAGE=${quotedBase} --build-arg PI_VERSION=${quotedPiVer} . </dev/null`,
      `podman image exists ${quotedTag}`,
      'printf "BUILD_OK=1\\n"',
    ].join("\n");

    const buildRes = await rexExecScript(
      machine,
      buildScript,
      {
        label: `podman-build-${machine.alias}`,
        timeoutMs: deps.remoteBuildTimeoutMs ?? DEFAULT_REX_REMOTE_BUILD_TIMEOUT_MS,
      },
      deps,
    );
    if (!buildRes.ok || parseKeyValues(buildRes.stdout).get("BUILD_OK") !== "1") {
      return {
        ok: false,
        alias: machine.alias,
        targetImage: target.tag,
        method: "remote_build",
        command: buildRes.command,
        exitCode: buildRes.ok ? 1 : buildRes.exitCode,
        stderr: buildRes.ok ? buildRes.stdout : buildRes.stderr,
        error: buildRes.ok
          ? `Remote Podman build on "${machine.alias}" did not confirm BUILD_OK=1 for "${target.tag}".`
          : buildRes.error,
        durationMs: Date.now() - startedAt,
      };
    }

    logger.info?.("remote_podman_image_sync_complete_rex", {
      alias: machine.alias,
      targetImage: target.tag,
      method: "remote_build",
      durationMs: Date.now() - startedAt,
    });
    return {
      ok: true,
      alias: machine.alias,
      targetImage: target.tag,
      method: "remote_build",
      durationMs: Date.now() - startedAt,
    };
  } finally {
    try {
      fs.rmSync(stageParent, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

/**
 * Provision remote `~/.pi/pi-config-settings.json` strictly over Rex (NEVER falls back to SSH).
 * Stages `{ url, token }` in a local `0o600` temp file, copies via `rex cp`, atomically merges
 * into `0o600` `~/.pi/pi-config-settings.json`, and deletes the temp file on exit (zero secrets in argv or `--env`).
 */
export async function provisionRemoteHubConfigViaRex(
  machine: Pick<RemoteMachineRecord, "alias" | "host" | "port" | "user" | "identityFile">,
  hubWsUrl: string,
  hubToken: string,
  deps: RexDeps = {},
): Promise<ProvisionRemoteHubConfigResult> {
  const normalizedUrl = parseRemoteWsUrl(hubWsUrl);
  if (!normalizedUrl) {
    return {
      ok: false,
      error: `Invalid hub WebSocket URL "${hubWsUrl}".`,
    };
  }
  const trimmedToken = typeof hubToken === "string" ? hubToken.trim() : "";
  if (!trimmedToken || CONTROL_CHAR_RE.test(trimmedToken) || /\s/.test(trimmedToken)) {
    return { ok: false, error: "Hub token must be a non-empty token without whitespace" };
  }

  const bothEnds = await probeRexBothEnds(machine, deps);
  if (!bothEnds.ok) {
    return { ok: false, error: bothEnds.error ?? "Rex both-ends check failed" };
  }

  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-rex-hub-cfg-"));
  const tokenNonce = crypto.randomBytes(8).toString("hex");
  const localPayloadPath = path.join(stageDir, `hub-cfg-${tokenNonce}.json`);
  const remoteTmpRel = `.pi-rex-hub-cfg-${tokenNonce}.json`;
  try {
    fs.writeFileSync(localPayloadPath, `${JSON.stringify({ url: normalizedUrl, token: trimmedToken })}\n`, {
      mode: 0o600,
    });
    try {
      fs.chmodSync(localPayloadPath, 0o600);
    } catch {
      /* ignore */
    }
    const cpRes = await rexCopyToRemote(machine, [localPayloadPath], remoteTmpRel, {}, deps);
    if (!cpRes.ok) {
      return { ok: false, error: cpRes.error };
    }

    const mergeNodeCode = [
      "const fs=require('fs'),os=require('os'),path=require('path');",
      `const src=path.join(os.homedir(),${JSON.stringify(remoteTmpRel)});`,
      "try{",
      "const p=JSON.parse(fs.readFileSync(src,'utf8'));",
      "const dir=path.join(os.homedir(),'.pi');",
      "fs.mkdirSync(dir,{recursive:true,mode:0o700});try{fs.chmodSync(dir,0o700);}catch{}",
      "const dst=path.join(dir,'pi-config-settings.json');",
      "let obj={};",
      "if(fs.existsSync(dst)){const raw=fs.readFileSync(dst,'utf8').trim();if(raw){const parsed=JSON.parse(raw);if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw new Error('Existing pi-config-settings.json is not a JSON object');obj=parsed;}}",
      "obj.pi_ws_remote_url=p.url;obj.pi_ws_remote_token=p.token;",
      "const tmp=dst+'.'+process.pid+'.'+Date.now()+'.tmp';",
      "fs.writeFileSync(tmp,JSON.stringify(obj,null,2)+'\\n',{encoding:'utf8',mode:0o600,flag:'wx'});",
      "try{fs.chmodSync(tmp,0o600);}catch{}fs.renameSync(tmp,dst);",
      "process.stdout.write('REMOTE_SETTINGS_PATH='+dst+'\\n');",
      "}finally{try{fs.unlinkSync(src);}catch{}}",
    ].join("");

    const mergeScript = [
      `TMP_SRC="$HOME/${remoteTmpRel}"`,
      'trap \'rm -f -- "$TMP_SRC"\' EXIT',
      `chmod 600 "$TMP_SRC" 2>/dev/null || true`,
      `if command -v node >/dev/null 2>&1; then node -e ${shellQuotePosix(mergeNodeCode)};`,
      `else echo 'node is required on the remote machine for Rex config provisioning' >&2; exit 127; fi`,
    ].join("\n");

    const execRes = await rexExecScript(machine, mergeScript, { label: `sync-${machine.alias}` }, deps);
    if (!execRes.ok) {
      return { ok: false, error: execRes.error };
    }
    const kv = parseKeyValues(execRes.stdout);
    const remoteSettingsPath = kv.get("REMOTE_SETTINGS_PATH")?.trim() || "";
    if (!remoteSettingsPath) {
      return {
        ok: false,
        error: `Rex config provisioning on "${machine.alias}" did not confirm REMOTE_SETTINGS_PATH in captured output (refusing to assume success).`,
      };
    }
    return { ok: true, remoteSettingsPath, hubWsUrl: normalizedUrl };
  } finally {
    try {
      fs.rmSync(stageDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

export const PI_CONFIG_RUNTIME_FILES = ["package.json", "settings-keys.json", "CHANGELOG.md"] as const;
export const PI_CONFIG_RUNTIME_DIRS = [
  "extensions",
  "extensions-dist",
  "scripts",
  "rules",
  "agents",
  "prompts",
  "skills",
  "templates",
] as const;
export const PI_CONFIG_EXCLUDED_DIRS = new Set([
  ".git",
  "node_modules",
  ".pi",
  ".venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".cache",
  ".worktrees",
  "coverage",
]);

export interface PiConfigRuntimeFileEntry {
  relPath: string;
  sourcePath: string;
  executable: boolean;
}

/**
 * Collect runtime files of a deployed `pi-orchestrator-config` package root in deterministic
 * sorted POSIX order, excluding `.git`, `node_modules`, dev caches, and symlinks.
 */
export function collectPiConfigRuntimeFiles(piConfigDir: string): PiConfigRuntimeFileEntry[] {
  const root = path.resolve(piConfigDir);
  const files: PiConfigRuntimeFileEntry[] = [];

  const maybeAddFile = (absPath: string, relPosix: string): void => {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(absPath);
    } catch {
      return;
    }
    if (st.isSymbolicLink() || !st.isFile()) return;
    if (CONTROL_CHAR_RE.test(relPosix)) return;
    files.push({
      relPath: relPosix,
      sourcePath: absPath,
      executable: (st.mode & 0o111) !== 0 || relPosix === "scripts/podman-peer-entrypoint.sh",
    });
  };

  for (const name of PI_CONFIG_RUNTIME_FILES) {
    maybeAddFile(path.join(root, name), name);
  }

  const walkDir = (absDir: string, relPrefix: string): void => {
    let entries: fs.Dirent[];
    try {
      const st = fs.lstatSync(absDir);
      if (st.isSymbolicLink() || !st.isDirectory()) return;
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (PI_CONFIG_EXCLUDED_DIRS.has(entry.name)) continue;
        walkDir(path.join(absDir, entry.name), `${relPrefix}/${entry.name}`);
        continue;
      }
      if (!entry.isFile()) continue;
      if (entry.name === ".DS_Store" || entry.name.endsWith(".pyc") || entry.name.endsWith(".pyo")) continue;
      maybeAddFile(path.join(absDir, entry.name), `${relPrefix}/${entry.name}`);
    }
  };

  for (const dirName of PI_CONFIG_RUNTIME_DIRS) {
    walkDir(path.join(root, dirName), dirName);
  }

  files.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return files;
}

/**
 * Compute a deterministic 16-hex-character SHA-256 content hash over the runtime files of
 * a `pi-orchestrator-config` package root (identical content -> identical remote cache dir).
 */
export function computePiConfigContentHash(
  piConfigDir: string,
  preCollected?: readonly PiConfigRuntimeFileEntry[],
): { hash: string; files: PiConfigRuntimeFileEntry[] } {
  const files = preCollected ? [...preCollected] : collectPiConfigRuntimeFiles(piConfigDir);
  const hasher = crypto.createHash("sha256");
  for (const entry of files) {
    hasher.update(entry.relPath, "utf8");
    hasher.update("\0");
    hasher.update(entry.executable ? "x" : "f");
    hasher.update("\0");
    hasher.update(fs.readFileSync(entry.sourcePath));
    hasher.update("\0");
  }
  return { hash: hasher.digest("hex").slice(0, 16), files };
}

export interface SyncRemotePiConfigOptions {
  piConfigDir?: string;
  packTarball?: (stageDir: string, tarballPath: string) => void | Promise<void>;
  /** Max cached `pi-orchestrator-config-*` versions retained on the remote host (default: 5). */
  maxCachedVersions?: number;
}

export type SyncRemotePiConfigResult =
  | {
      ok: true;
      remoteDir: string;
      entrypointPath: string;
      hash: string;
      cached: boolean;
      fileCount: number;
    }
  | { ok: false; error: string };

/**
 * Non-blocking async variant of `collectPiConfigRuntimeFiles()` so remote peer startup
 * never blocks the host Node event loop scanning `pi-orchestrator-config`.
 */
export async function collectPiConfigRuntimeFilesAsync(piConfigDir: string): Promise<PiConfigRuntimeFileEntry[]> {
  const root = path.resolve(piConfigDir);
  const files: PiConfigRuntimeFileEntry[] = [];

  const maybeAddFile = async (absPath: string, relPosix: string): Promise<void> => {
    let st: fs.Stats;
    try {
      st = await fs.promises.lstat(absPath);
    } catch {
      return;
    }
    if (st.isSymbolicLink() || !st.isFile()) return;
    if (CONTROL_CHAR_RE.test(relPosix)) return;
    files.push({
      relPath: relPosix,
      sourcePath: absPath,
      executable: (st.mode & 0o111) !== 0 || relPosix === "scripts/podman-peer-entrypoint.sh",
    });
  };

  for (const name of PI_CONFIG_RUNTIME_FILES) {
    await maybeAddFile(path.join(root, name), name);
  }

  const walkDir = async (absDir: string, relPrefix: string): Promise<void> => {
    let entries: fs.Dirent[];
    try {
      const st = await fs.promises.lstat(absDir);
      if (st.isSymbolicLink() || !st.isDirectory()) return;
      entries = await fs.promises.readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (PI_CONFIG_EXCLUDED_DIRS.has(entry.name)) continue;
        await walkDir(path.join(absDir, entry.name), `${relPrefix}/${entry.name}`);
        continue;
      }
      if (!entry.isFile()) continue;
      if (entry.name === ".DS_Store" || entry.name.endsWith(".pyc") || entry.name.endsWith(".pyo")) continue;
      await maybeAddFile(path.join(absDir, entry.name), `${relPrefix}/${entry.name}`);
    }
  };

  for (const dirName of PI_CONFIG_RUNTIME_DIRS) {
    await walkDir(path.join(root, dirName), dirName);
  }

  files.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return files;
}

/**
 * Non-blocking async variant of `computePiConfigContentHash()`.
 */
export async function computePiConfigContentHashAsync(
  piConfigDir: string,
  preCollected?: readonly PiConfigRuntimeFileEntry[],
): Promise<{ hash: string; files: PiConfigRuntimeFileEntry[] }> {
  const files = preCollected ? [...preCollected] : await collectPiConfigRuntimeFilesAsync(piConfigDir);
  const hasher = crypto.createHash("sha256");
  for (const entry of files) {
    hasher.update(entry.relPath, "utf8");
    hasher.update("\0");
    hasher.update(entry.executable ? "x" : "f");
    hasher.update("\0");
    hasher.update(await fs.promises.readFile(entry.sourcePath));
    hasher.update("\0");
  }
  return { hash: hasher.digest("hex").slice(0, 16), files };
}

/**
 * Sync the host's deployed `pi-orchestrator-config` runtime files once per deterministic content
 * hash onto a remote host under `${remoteHome}/.pi/remote-runtime/pi-orchestrator-config-<hash>`
 * strictly via Rex (`rex cp` tarball + lock-serialized atomic remote extract). Skips transfer on
 * cache hit (0s), avoids blocking the host event loop, and prunes stale cached versions beyond
 * `maxCachedVersions` (default 5).
 */
export async function syncRemotePiConfigViaRex(
  machine: Pick<RemoteMachineRecord, "alias" | "user" | "host" | "port" | "identityFile">,
  remoteHome: string,
  opts: SyncRemotePiConfigOptions = {},
  deps: RexDeps = {},
): Promise<SyncRemotePiConfigResult> {
  const logger = deps.logger ?? defaultLog;
  if (!remoteHome || !remoteHome.startsWith("/") || CONTROL_CHAR_RE.test(remoteHome)) {
    return { ok: false, error: `Invalid remote home path for pi-config sync: "${remoteHome}"` };
  }

  const piConfigDir = path.resolve(opts.piConfigDir ?? resolvePackageRoot());
  const { hash, files } = await computePiConfigContentHashAsync(piConfigDir);
  if (files.length === 0) {
    return {
      ok: false,
      error: `No runtime files found under pi-orchestrator-config root "${piConfigDir}".`,
    };
  }
  const hasEntrypoint = files.some((f) => f.relPath === "scripts/podman-peer-entrypoint.sh");
  if (!hasEntrypoint) {
    return {
      ok: false,
      error: `Required scripts/podman-peer-entrypoint.sh not found under "${piConfigDir}".`,
    };
  }

  const remoteRuntimeRoot = `${remoteHome.replace(/\/+$/, "")}/.pi/remote-runtime`;
  const remoteDir = `${remoteRuntimeRoot}/pi-orchestrator-config-${hash}`;
  const entrypointPath = `${remoteDir}/scripts/podman-peer-entrypoint.sh`;

  const cacheCheckScript = [
    "set -eu",
    `mkdir -p ${shellQuotePosix(remoteRuntimeRoot)}`,
    `chmod 755 ${shellQuotePosix(remoteRuntimeRoot)}`,
    `if [ -f ${shellQuotePosix(`${remoteDir}/.pi-sync-complete`)} ] && [ -x ${shellQuotePosix(entrypointPath)} ]; then`,
    `  touch ${shellQuotePosix(remoteDir)} 2>/dev/null || true`,
    '  printf "PI_CONFIG_CACHED=1\\n"',
    "else",
    '  printf "PI_CONFIG_CACHED=0\\n"',
    "fi",
  ].join("\n");

  const checkRes = await rexExecScript(
    machine,
    cacheCheckScript,
    { label: `piconfig-check-${machine.alias}`, timeoutMs: deps.timeoutMs ?? DEFAULT_REX_TIMEOUT_MS },
    deps,
  );
  if (!checkRes.ok) {
    logger.warn?.("remote_pi_config_cache_check_failed", {
      alias: machine.alias,
      hash,
      error: checkRes.error,
    });
    return { ok: false, error: checkRes.error };
  }

  if (parseKeyValues(checkRes.stdout).get("PI_CONFIG_CACHED") === "1") {
    logger.info?.("remote_pi_config_cache_hit", {
      alias: machine.alias,
      hash,
      remoteDir,
      fileCount: files.length,
    });
    return { ok: true, remoteDir, entrypointPath, hash, cached: true, fileCount: files.length };
  }

  const stageRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-rex-piconfig-"));
  const stageTree = path.join(stageRoot, "tree");
  const tarballPath = path.join(stageRoot, `pi-config-${hash}.tar.gz`);
  const nonce = crypto.randomBytes(6).toString("hex");
  const remoteTarball = `${remoteRuntimeRoot}/.pi-config-${hash}-${nonce}.tar.gz`;
  const remoteTmpDir = `${remoteDir}.tmp.${nonce}`;
  const maxCached = Math.max(1, Math.floor(opts.maxCachedVersions ?? 5));

  try {
    await fs.promises.mkdir(stageTree, { recursive: true, mode: 0o755 });
    for (const entry of files) {
      const dst = path.join(stageTree, ...entry.relPath.split("/"));
      await fs.promises.mkdir(path.dirname(dst), { recursive: true, mode: 0o755 });
      await fs.promises.copyFile(entry.sourcePath, dst);
      try {
        await fs.promises.chmod(dst, entry.executable ? 0o755 : 0o644);
      } catch {
        /* ignore */
      }
    }

    if (opts.packTarball) {
      await opts.packTarball(stageTree, tarballPath);
    } else {
      await execFileAsync("tar", ["-czf", tarballPath, "-C", stageTree, "."], {
        timeout: 60_000,
      });
    }

    const cpRes = await rexCopyToRemote(machine, [tarballPath], remoteTarball, { timeoutMs: 120_000 }, deps);
    if (!cpRes.ok) {
      logger.error?.("remote_pi_config_cp_failed", {
        alias: machine.alias,
        hash,
        error: cpRes.error,
      });
      return { ok: false, error: cpRes.error };
    }

    // Serialize target directory promotion with an atomic `mkdir` lockdir so two concurrent
    // cache-miss launches can NEVER remove a completed `$TARGET` that another peer is mounting.
    const extractScript = [
      "set -eu",
      `RUNTIME_ROOT=${shellQuotePosix(remoteRuntimeRoot)}`,
      `TARBALL=${shellQuotePosix(remoteTarball)}`,
      `TMP_EXTRACT=${shellQuotePosix(remoteTmpDir)}`,
      `TARGET=${shellQuotePosix(remoteDir)}`,
      `LOCK=${shellQuotePosix(`${remoteDir}.lock`)}`,
      "LOCK_HELD=0",
      'cleanup() { rm -f -- "$TARBALL"; rm -rf -- "$TMP_EXTRACT"; if [ "$LOCK_HELD" -eq 1 ]; then rmdir -- "$LOCK" 2>/dev/null || true; fi; }',
      "trap cleanup EXIT",
      'rm -rf -- "$TMP_EXTRACT"',
      'mkdir -p "$TMP_EXTRACT"',
      'tar -xzf "$TARBALL" -C "$TMP_EXTRACT"',
      'chmod -R a+rX "$TMP_EXTRACT"',
      'chmod 755 "$TMP_EXTRACT/scripts/podman-peer-entrypoint.sh"',
      `printf '%s\\n' ${shellQuotePosix(hash)} > "$TMP_EXTRACT/.pi-sync-complete"`,
      "_wait=0",
      'while ! mkdir "$LOCK" 2>/dev/null; do',
      '  if [ -f "$TARGET/.pi-sync-complete" ]; then',
      '    rm -rf -- "$TMP_EXTRACT"',
      "    exit 0",
      "  fi",
      '  _wait=$((_wait + 1))',
      '  if [ "$_wait" -ge 30 ]; then',
      '    printf "Timed out waiting for pi-config sync lock %s\\n" "$LOCK" >&2',
      "    exit 1",
      "  fi",
      "  sleep 1",
      "done",
      "LOCK_HELD=1",
      'if [ -f "$TARGET/.pi-sync-complete" ]; then',
      '  rm -rf -- "$TMP_EXTRACT"',
      "else",
      '  if [ -e "$TARGET" ]; then',
      '    STALE="$TARGET.incomplete.$$"',
      '    rm -rf -- "$STALE"',
      '    mv -- "$TARGET" "$STALE" 2>/dev/null || true',
      '    rm -rf -- "$STALE" 2>/dev/null || true',
      "  fi",
      '  mv -- "$TMP_EXTRACT" "$TARGET"',
      "fi",
      // Prune stale cached versions beyond maxCached (never removing $TARGET or in-flight .tmp/.lock entries).
      `KEEP_AFTER=$(( ${maxCached} + 1 ))`,
      'for _old in $(ls -1dt "$RUNTIME_ROOT"/pi-orchestrator-config-* 2>/dev/null | grep -vE \'\\.(tmp|lock|incomplete)\' | tail -n +"$KEEP_AFTER" || true); do',
      '  if [ "$_old" != "$TARGET" ] && [ -d "$_old" ]; then',
      '    rm -rf -- "$_old" 2>/dev/null || true',
      "  fi",
      "done",
    ].join("\n");

    const extractRes = await rexExecScript(
      machine,
      extractScript,
      { label: `piconfig-extract-${machine.alias}`, timeoutMs: 120_000, captureOutput: false },
      deps,
    );
    if (!extractRes.ok) {
      logger.error?.("remote_pi_config_extract_failed", {
        alias: machine.alias,
        hash,
        error: extractRes.error,
      });
      return { ok: false, error: extractRes.error };
    }

    logger.info?.("remote_pi_config_synced", {
      alias: machine.alias,
      hash,
      remoteDir,
      fileCount: files.length,
    });
    return { ok: true, remoteDir, entrypointPath, hash, cached: false, fileCount: files.length };
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    logger.error?.("remote_pi_config_sync_failed", {
      alias: machine.alias,
      hash,
      error: detail,
    });
    return { ok: false, error: `Failed to sync pi-orchestrator-config to "${machine.alias}": ${detail}` };
  } finally {
    try {
      await fs.promises.rm(stageRoot, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

// ── Remote Rex Version Sync via Rex (#1956) ─────────────────────────

export interface SyncRemoteRexOptions {
  /** Force restart even when active supervised COMS peers are running on this machine. */
  forceRestart?: boolean;
  /** Exact names of active supervised COMS peers currently running on this machine. */
  activePeerNames?: readonly string[];
  /** Timeout for remote upgrade commands in ms (default 120_000). */
  timeoutMs?: number;
  /** Poll interval in ms after triggering cgroup-safe systemd restart (default 500). */
  pollIntervalMs?: number;
  /** Max poll window in ms waiting for restarted remote Rex version to match local (default 20_000). */
  restartPollTimeoutMs?: number;
}

const DEFAULT_REX_SYNC_TIMEOUT_MS = 120_000;
/** Caller RPC timeout ceiling exceeding worst-case probes + inspect + upgrade + restart + poll. */
export const DEFAULT_REX_SYNC_RPC_TIMEOUT_MS = 240_000;
const DEFAULT_REX_RESTART_POLL_INTERVAL_MS = 500;
const DEFAULT_REX_RESTART_POLL_TIMEOUT_MS = 20_000;

function buildRemoteRexInspectScript(): string {
  return [
    'OS=$(uname -s 2>/dev/null || true)',
    'ARCH=$(uname -m 2>/dev/null || true)',
    'REX_BIN=$(command -v rex 2>/dev/null || true)',
    'if [ -z "$REX_BIN" ] && [ -x "$HOME/.local/bin/rex" ]; then REX_BIN="$HOME/.local/bin/rex"; fi',
    'REX_REAL_BIN="$REX_BIN"',
    'if [ -n "$REX_BIN" ]; then',
    '  if command -v readlink >/dev/null 2>&1; then REX_REAL_BIN=$(readlink -f "$REX_BIN" 2>/dev/null || printf "%s" "$REX_BIN")',
    '  elif command -v realpath >/dev/null 2>&1; then REX_REAL_BIN=$(realpath "$REX_BIN" 2>/dev/null || printf "%s" "$REX_BIN")',
    '  fi',
    'fi',
    'REX_DISK_VER=""',
    'REX_DISK_API=""',
    'if [ -n "$REX_BIN" ]; then',
    '  REX_DISK_OUT=$("$REX_BIN" version 2>/dev/null || true)',
    '  REX_DISK_VER=$(printf "%s\\n" "$REX_DISK_OUT" | head -n 1 || true)',
    '  REX_DISK_API=$(printf "%s\\n" "$REX_DISK_OUT" | sed -n \'/^[[:space:]]*[Aa][Pp][Ii]:/{p;q;}\' || true)',
    'fi',
    'IS_USER_LOCAL=0',
    'if [ -n "$REX_REAL_BIN" ]; then',
    '  case "$REX_REAL_BIN" in',
    '    "$HOME/.local/bin"/*) IS_USER_LOCAL=1 ;;',
    '  esac',
    'fi',
    'PKG_KIND=none',
    'if [ -n "$REX_REAL_BIN" ]; then',
    '  if command -v rpm >/dev/null 2>&1 && (rpm -qf "$REX_REAL_BIN" >/dev/null 2>&1 || rpm -qf "$REX_BIN" >/dev/null 2>&1); then PKG_KIND=rpm',
    '  elif command -v dpkg >/dev/null 2>&1 && (dpkg -S "$REX_REAL_BIN" >/dev/null 2>&1 || dpkg -S "$REX_BIN" >/dev/null 2>&1); then PKG_KIND=deb',
    '  fi',
    'fi',
    'PKG_MGR=none',
    'if command -v dnf >/dev/null 2>&1; then PKG_MGR=dnf',
    'elif command -v apt-get >/dev/null 2>&1; then PKG_MGR=apt-get',
    'fi',
    'IS_ROOT=0',
    '[ "$(id -u 2>/dev/null || echo 1)" = "0" ] && IS_ROOT=1 || true',
    'SUDO_NOPASS=0',
    'if [ "$IS_ROOT" = "1" ]; then SUDO_NOPASS=1',
    'elif command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then SUDO_NOPASS=1',
    'fi',
    'HAS_SYSTEMCTL=0',
    'REX_SERVICE_ACTIVE=0',
    'if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then',
    '  HAS_SYSTEMCTL=1',
    '  if systemctl --user is-active --quiet rex.service 2>/dev/null; then REX_SERVICE_ACTIVE=1; fi',
    'fi',
    'HAS_SYSTEMD_RUN=0',
    'command -v systemd-run >/dev/null 2>&1 && HAS_SYSTEMD_RUN=1 || true',
    'HAS_DOWNLOADER=none',
    'if command -v curl >/dev/null 2>&1; then HAS_DOWNLOADER=curl',
    'elif command -v wget >/dev/null 2>&1; then HAS_DOWNLOADER=wget',
    'fi',
    'printf "OS=%s\\n" "$OS"',
    'printf "ARCH=%s\\n" "$ARCH"',
    'printf "REX_BIN=%s\\n" "$REX_BIN"',
    'printf "REX_REAL_BIN=%s\\n" "$REX_REAL_BIN"',
    'printf "REX_DISK_VER=%s\\n" "$REX_DISK_VER"',
    'printf "REX_DISK_API=%s\\n" "$REX_DISK_API"',
    'printf "IS_USER_LOCAL=%s\\n" "$IS_USER_LOCAL"',
    'printf "PKG_KIND=%s\\n" "$PKG_KIND"',
    'printf "PKG_MGR=%s\\n" "$PKG_MGR"',
    'printf "IS_ROOT=%s\\n" "$IS_ROOT"',
    'printf "SUDO_NOPASS=%s\\n" "$SUDO_NOPASS"',
    'printf "HAS_SYSTEMCTL=%s\\n" "$HAS_SYSTEMCTL"',
    'printf "REX_SERVICE_ACTIVE=%s\\n" "$REX_SERVICE_ACTIVE"',
    'printf "HAS_SYSTEMD_RUN=%s\\n" "$HAS_SYSTEMD_RUN"',
    'printf "HAS_DOWNLOADER=%s\\n" "$HAS_DOWNLOADER"',
  ].join("\n");
}

function buildPostUpgradeVersionLines(versionCmd: string): string[] {
  return [
    `NEW_REX_OUT=$(${versionCmd})`,
    'NEW_REX_VER=$(printf "%s\\n" "$NEW_REX_OUT" | head -n 1 || true)',
    'NEW_REX_API=$(printf "%s\\n" "$NEW_REX_OUT" | sed -n \'/^[[:space:]]*[Aa][Pp][Ii]:/{p;q;}\' || true)',
    'printf "NEW_REX_VER=%s\\n" "$NEW_REX_VER"',
    'printf "NEW_REX_API=%s\\n" "$NEW_REX_API"',
  ];
}

function buildInstallerDownloadAndExecLines(
  channel: RexReleaseChannel,
  execCmd: string,
  extraFlags: string,
  versionProbeExpr: string,
): string {
  const quotedUrl = shellQuotePosix(REX_INSTALLER_URL);
  const quotedChannel = shellQuotePosix(channel);
  const flagsPart = extraFlags ? ` ${extraFlags}` : "";
  return [
    "set -eu",
    'TMP=$(mktemp "${TMPDIR:-/tmp}/pi-rex-install.XXXXXX.sh")',
    'trap \'rm -f -- "$TMP"\' EXIT INT TERM',
    `if command -v curl >/dev/null 2>&1; then curl -fsSL ${quotedUrl} -o "$TMP";`,
    `elif command -v wget >/dev/null 2>&1; then wget -qO "$TMP" ${quotedUrl};`,
    'else echo "Neither curl nor wget is available on remote host" >&2; exit 127; fi',
    `${execCmd} "$TMP"${flagsPart} --channel ${quotedChannel}`,
    ...buildPostUpgradeVersionLines(versionProbeExpr),
  ].join("\n");
}

function buildSudoRequiredUserAction(opts: {
  alias: string;
  user: string;
  host: string;
  target: string;
  installKind: "rpm" | "deb";
  localVersion: string;
  channel: RexReleaseChannel;
  remoteChannel: RexReleaseChannel;
  rexServiceActive: boolean;
}): RexUserAction {
  const restartCmd = opts.rexServiceActive
    ? "systemctl --user restart --no-block rex.service"
    : "rex server stop && rex server start";
  const sameChannel = opts.remoteChannel === opts.channel;
  const hostPkgCmd =
    opts.installKind === "rpm"
      ? sameChannel
        ? `sudo dnf upgrade -y --refresh rex && ${restartCmd}`
        : `sudo dnf distro-sync -y --refresh rex && ${restartCmd}`
      : `sudo apt-get update && sudo apt-get install -y rex && ${restartCmd}`;
  const hubInstallCmd = `rex server install --package --channel ${opts.channel} ${opts.target}`;
  const primaryCommand = sameChannel ? hostPkgCmd : hubInstallCmd;
  const pkgLabel = opts.installKind.toUpperCase();
  const steps = sameChannel
    ? [
        `Connect to ${opts.alias} (${opts.user}@${opts.host}) where interactive sudo is available.`,
        `Upgrade the system ${pkgLabel} package and restart Rex: ${hostPkgCmd}`,
        `Or run from the local hub: ${hubInstallCmd}`,
        `Verify both ends match: rex -S ${opts.target} whoami --json`,
      ]
    : [
        `Remote ${opts.alias} has a system ${pkgLabel} package on channel "${opts.remoteChannel}" while local hub runs "${opts.channel}" (${opts.localVersion}) and passwordless sudo is unavailable.`,
        `Run from the local hub (switches repo channel and installs package): ${hubInstallCmd}`,
        `Or switch the ${pkgLabel} repo on ${opts.alias} to "${opts.channel}" and run: ${hostPkgCmd}`,
        `Verify both ends match: rex -S ${opts.target} whoami --json`,
      ];
  return {
    title: `Interactive sudo password required to upgrade Rex on ${opts.alias}`,
    reason: "sudo_password_required",
    summary: `Rex on ${opts.alias} is installed as a system ${pkgLabel} package and passwordless sudo (sudo -n true) failed. Run the upgrade command with interactive sudo.`,
    steps,
    command: primaryCommand,
  };
}

/**
 * Synchronize remote `rex server` version to match the local hub `rex` CLI strictly over Rex
 * (`rexExecScript` + `probeLocalRex` + `probeRemoteRex` — ZERO raw `ssh` spawns).
 *
 * Automatically performs a cgroup-safe systemd restart (`systemctl --user restart --no-block rex.service`
 * or `systemd-run --user --no-block sh -c 'rex server stop && rex server start'`) because Rex runs
 * with `--restore` by default, and polls `probeRemoteRex()` until the remote version matches local.
 *
 * Stops with structured `userAction` ONLY when unattended completion is unsafe or impossible:
 * - Active supervised COMS peers on the machine (`activePeerNames.length > 0 && !forceRestart`)
 * - System package (`/usr/bin/rex`) where `sudo -n true` fails (`sudo_password_required`)
 * - Unsupported platform/package manager or non-systemd host (`unsupported_platform` / `manual_restart_required`)
 */
export async function syncRemoteRexViaRex(
  machine: Pick<RemoteMachineRecord, "alias" | "host" | "port" | "user" | "identityFile">,
  opts: SyncRemoteRexOptions = {},
  deps: RexDeps = {},
): Promise<SyncRemoteRexResult> {
  const startedAt = Date.now();
  const logger = deps.logger ?? defaultLog;
  const target = formatRexSshTarget(machine);
  const timeoutMs = opts.timeoutMs ?? deps.timeoutMs ?? DEFAULT_REX_SYNC_TIMEOUT_MS;
  const pollIntervalMs = Math.max(0, opts.pollIntervalMs ?? DEFAULT_REX_RESTART_POLL_INTERVAL_MS);
  const restartPollTimeoutMs = Math.max(0, opts.restartPollTimeoutMs ?? DEFAULT_REX_RESTART_POLL_TIMEOUT_MS);

  const local = await probeLocalRex(deps);
  if (!local.ok) {
    const error = formatRexFailureMessage({
      action: "local CLI probe (version)",
      target,
      command: local.command,
      exitCode: local.exitCode,
      stderr: local.stderr || "rex binary not found on PATH",
      missing: "local",
    });
    logger.warn?.("rex_sync_local_missing", { alias: machine.alias, target, exitCode: local.exitCode });
    return {
      ok: false,
      alias: machine.alias,
      target,
      status: "failed",
      reason: "local_rex_missing",
      localVersion: null,
      remoteVersionBefore: null,
      remoteVersionAfter: null,
      channel: "stable",
      restarted: false,
      userAction: null,
      error,
      durationMs: Date.now() - startedAt,
    };
  }

  const localNorm = normalizeRexVersion(local.version);
  const channel = inferRexReleaseChannel(localNorm);
  const remote = await probeRemoteRex(machine, deps);
  if (!remote.ok) {
    const error = isMachineUnreachable(remote)
      ? formatMachineUnreachableMessage(target, remote)
      : formatRexFailureMessage({
          action: "remote server probe (whoami)",
          target,
          command: remote.command,
          exitCode: remote.exitCode,
          stderr: remote.stderr || "Remote rex server did not respond to whoami --json",
          missing: "remote",
        });
    logger.warn?.("rex_sync_remote_unreachable", { alias: machine.alias, target, exitCode: remote.exitCode });
    return {
      ok: false,
      alias: machine.alias,
      target,
      status: "failed",
      reason: "remote_rex_unreachable",
      localVersion: localNorm,
      remoteVersionBefore: null,
      remoteVersionAfter: null,
      channel,
      restarted: false,
      userAction: null,
      error,
      durationMs: Date.now() - startedAt,
    };
  }

  const remoteNormBefore = normalizeRexVersion(remote.version);
  const remoteApiCompat = evaluateRexApiCompatibility(local, remote.apiRev);
  if ((localNorm && remoteNormBefore && localNorm === remoteNormBefore) || remoteApiCompat === "compatible") {
    logger.info?.("rex_sync_up_to_date", {
      alias: machine.alias,
      target,
      localVersion: localNorm,
      remoteVersion: remoteNormBefore,
      remoteApiRev: remote.apiRev,
      apiCompatible: remoteApiCompat === "compatible",
      channel,
    });
    return {
      ok: true,
      alias: machine.alias,
      target,
      status: "up_to_date",
      reason: "up_to_date",
      localVersion: localNorm,
      remoteVersionBefore: remoteNormBefore,
      remoteVersionAfter: remoteNormBefore,
      channel,
      restarted: false,
      userAction: null,
      error: null,
      durationMs: Date.now() - startedAt,
    };
  }

  if (remoteApiCompat === "local_outdated") {
    const remoteChannel = remoteNormBefore ? inferRexReleaseChannel(remoteNormBefore) : channel;
    const userAction = buildLocalOutdatedUserAction({
      target,
      alias: machine.alias,
      localVersion: localNorm,
      localSupportedApiMin: local.supportedApiMin!,
      localSupportedApiMax: local.supportedApiMax!,
      remoteVersion: remoteNormBefore,
      remoteApiRev: remote.apiRev!,
      channel: remoteChannel,
      context: "probe",
    });
    logger.warn?.("rex_sync_local_outdated", {
      alias: machine.alias,
      target,
      localVersion: localNorm,
      localApiRev: local.apiRev,
      localSupportedApiMin: local.supportedApiMin,
      localSupportedApiMax: local.supportedApiMax,
      remoteVersion: remoteNormBefore,
      remoteApiRev: remote.apiRev,
      channel: remoteChannel,
      context: "probe",
    });
    return {
      ok: false,
      alias: machine.alias,
      target,
      status: "user_action_required",
      reason: "local_outdated",
      localVersion: localNorm,
      remoteVersionBefore: remoteNormBefore,
      remoteVersionAfter: remoteNormBefore,
      channel,
      restarted: false,
      userAction,
      error: userAction.summary,
      durationMs: Date.now() - startedAt,
    };
  }

  const activePeers = Array.from(
    new Set((opts.activePeerNames ?? []).map((p) => String(p).trim()).filter(Boolean)),
  );
  if (activePeers.length > 0 && opts.forceRestart !== true) {
    const peerList = activePeers.join(", ");
    const installCmd = `rex server install --channel ${channel} ${target}`;
    const userAction: RexUserAction = {
      title: `Active supervised COMS peers running on ${machine.alias}`,
      reason: "active_peers",
      summary: `Cannot restart Rex automatically on ${machine.alias} while active supervised COMS peer(s) are running (${peerList}). Restarting Rex tears down their Rex blocks and triggers cleanup_rex_podman.`,
      steps: [
        `Stop the active supervised peer(s) on ${machine.alias}: ${peerList}`,
        `Re-run Sync Rex once no supervised peers are running on ${machine.alias}.`,
        `Or explicitly confirm Force Restart (forceRestart: true) to upgrade and restart Rex immediately (interrupts active peers).`,
      ],
      command: installCmd,
    };
    const error = `Sync Rex paused on "${machine.alias}": active supervised peer(s) running (${peerList}). Stop those peers first or re-run with forceRestart: true.`;
    logger.warn?.("rex_sync_blocked_active_peers", {
      alias: machine.alias,
      target,
      activePeers,
      localVersion: localNorm,
      remoteVersionBefore: remoteNormBefore,
    });
    return {
      ok: false,
      alias: machine.alias,
      target,
      status: "restart_required",
      reason: "active_peers",
      localVersion: localNorm,
      remoteVersionBefore: remoteNormBefore,
      remoteVersionAfter: remoteNormBefore,
      channel,
      restarted: false,
      activePeers,
      userAction,
      error,
      durationMs: Date.now() - startedAt,
    };
  }

  const inspectRes = await rexExecScript(
    machine,
    buildRemoteRexInspectScript(),
    { label: `rex-inspect-${machine.alias}`, timeoutMs: Math.min(timeoutMs, 20_000) },
    deps,
  );
  if (!inspectRes.ok) {
    logger.error?.("rex_sync_inspect_failed", {
      alias: machine.alias,
      target,
      exitCode: inspectRes.exitCode,
      error: inspectRes.error,
    });
    return {
      ok: false,
      alias: machine.alias,
      target,
      status: "failed",
      reason: "upgrade_failed",
      localVersion: localNorm,
      remoteVersionBefore: remoteNormBefore,
      remoteVersionAfter: remoteNormBefore,
      channel,
      restarted: false,
      userAction: null,
      error: inspectRes.error,
      durationMs: Date.now() - startedAt,
    };
  }

  const inspectKv = parseKeyValues(inspectRes.stdout);
  const remoteOs = inspectKv.get("OS") || "";
  const remoteRexBin = inspectKv.get("REX_BIN") || "";
  const remoteRexRealBin = inspectKv.get("REX_REAL_BIN") || remoteRexBin;
  const diskNormBefore = normalizeRexVersion(inspectKv.get("REX_DISK_VER"));
  const isUserLocal = inspectKv.get("IS_USER_LOCAL") === "1";
  const pkgKind = inspectKv.get("PKG_KIND") || "none";
  const pkgMgr = inspectKv.get("PKG_MGR") || "none";
  const isRoot = inspectKv.get("IS_ROOT") === "1";
  const canSudo = isRoot || inspectKv.get("SUDO_NOPASS") === "1";
  const hasSystemctl = inspectKv.get("HAS_SYSTEMCTL") === "1";
  const rexServiceActive = inspectKv.get("REX_SERVICE_ACTIVE") === "1";
  const hasSystemdRun = inspectKv.get("HAS_SYSTEMD_RUN") === "1";
  const hasDownloader = inspectKv.get("HAS_DOWNLOADER") || "none";

  const installKind: RexSyncInstallKind =
    pkgKind === "rpm"
      ? "rpm"
      : pkgKind === "deb"
        ? "deb"
        : isUserLocal
          ? "user_local"
          : remoteRexRealBin.startsWith("/usr/") || remoteRexRealBin.startsWith("/opt/")
            ? "system_unknown"
            : "unknown";

  logger.info?.("rex_sync_inspected", {
    alias: machine.alias,
    target,
    remoteOs,
    remoteRexBin,
    remoteRexRealBin,
    installKind,
    pkgMgr,
    canSudo,
    hasSystemctl,
    rexServiceActive,
    hasSystemdRun,
    localVersion: localNorm,
    remoteVersionBefore: remoteNormBefore,
    diskVersionBefore: diskNormBefore,
    channel,
  });

  const diskBeforeParsed = parseRexVersionOutput(
    [inspectKv.get("REX_DISK_VER") ?? "", inspectKv.get("REX_DISK_API") ?? ""].filter(Boolean).join("\n"),
  );
  const diskBeforeCompat = evaluateRexApiCompatibility(local, diskBeforeParsed.apiRev);
  if (diskBeforeCompat === "local_outdated") {
    const upgradeChannel = diskNormBefore ? inferRexReleaseChannel(diskNormBefore) : channel;
    const userAction = buildLocalOutdatedUserAction({
      target,
      alias: machine.alias,
      localVersion: localNorm,
      localSupportedApiMin: local.supportedApiMin!,
      localSupportedApiMax: local.supportedApiMax!,
      remoteVersion: diskNormBefore,
      remoteApiRev: diskBeforeParsed.apiRev!,
      channel: upgradeChannel,
      context: "sync_upstream_ahead",
    });
    logger.warn?.("rex_sync_local_outdated", {
      alias: machine.alias,
      target,
      localVersion: localNorm,
      localApiRev: local.apiRev,
      localSupportedApiMin: local.supportedApiMin,
      localSupportedApiMax: local.supportedApiMax,
      actualOnDisk: diskNormBefore,
      remoteApiRev: diskBeforeParsed.apiRev,
      installKind,
      channel: upgradeChannel,
      context: "disk_already_ahead",
    });
    return {
      ok: false,
      alias: machine.alias,
      target,
      status: "user_action_required",
      reason: "local_outdated",
      localVersion: localNorm,
      remoteVersionBefore: remoteNormBefore,
      remoteVersionAfter: diskNormBefore,
      channel,
      installKind,
      restarted: false,
      userAction,
      error: userAction.summary,
      durationMs: Date.now() - startedAt,
    };
  }
  const diskIsNewerCompatible = Boolean(
    diskBeforeCompat === "compatible" &&
      remote.apiRev != null &&
      diskBeforeParsed.apiRev != null &&
      diskBeforeParsed.apiRev > remote.apiRev,
  );
  const alreadyUpgradedOnDisk = Boolean(
    diskNormBefore && ((localNorm && diskNormBefore === localNorm) || diskIsNewerCompatible),
  );
  const remoteChannel = inferRexReleaseChannel(remoteNormBefore);
  let expectedDiskVer: string | null = alreadyUpgradedOnDisk ? diskNormBefore : localNorm;

  if (!alreadyUpgradedOnDisk) {
    let upgradeScript: string | null = null;
    if (installKind === "user_local") {
      // Upstream pkgs.superlogical.com/rex/install.sh supports Linux and FreeBSD only (not macOS/Darwin).
      if ((remoteOs !== "Linux" && remoteOs !== "FreeBSD") || hasDownloader === "none") {
        const installCmd = `rex server install --channel ${channel} ${target}`;
        const userAction: RexUserAction = {
          title: `Manual Rex upgrade required on ${machine.alias}`,
          reason: "unsupported_platform",
          summary: `Cannot automatically download and upgrade user-local Rex on ${machine.alias} (os=${remoteOs || "unknown"}, downloader=${hasDownloader}).`,
          steps: [
            `Upgrade Rex on ${machine.alias} to ${localNorm ?? "local version"} (${channel}) using the official instructions: ${REX_INSTALL_DOCS_URL}`,
            `Or run from the local hub: ${installCmd}`,
            `Restart remote Rex if needed: rex server stop && rex server start`,
          ],
          command: installCmd,
        };
        logger.warn?.("rex_sync_unsupported_platform", { alias: machine.alias, remoteOs, installKind, hasDownloader });
        return {
          ok: false,
          alias: machine.alias,
          target,
          status: "user_action_required",
          reason: "unsupported_platform",
          localVersion: localNorm,
          remoteVersionBefore: remoteNormBefore,
          remoteVersionAfter: remoteNormBefore,
          channel,
          installKind,
          restarted: false,
          userAction,
          error: userAction.summary,
          durationMs: Date.now() - startedAt,
        };
      }
      upgradeScript = buildInstallerDownloadAndExecLines(
        channel,
        "sh",
        "--user",
        '"$HOME/.local/bin/rex" version 2>/dev/null || rex version 2>/dev/null || true',
      );
    } else if (installKind === "rpm" || installKind === "deb") {
      if (!canSudo) {
        const userAction = buildSudoRequiredUserAction({
          alias: machine.alias,
          user: machine.user,
          host: machine.host,
          target,
          installKind,
          localVersion: localNorm ?? "latest",
          channel,
          remoteChannel,
          rexServiceActive,
        });
        logger.warn?.("rex_sync_sudo_password_required", {
          alias: machine.alias,
          target,
          installKind,
          channel,
          remoteChannel,
        });
        return {
          ok: false,
          alias: machine.alias,
          target,
          status: "user_action_required",
          reason: "sudo_password_required",
          localVersion: localNorm,
          remoteVersionBefore: remoteNormBefore,
          remoteVersionAfter: remoteNormBefore,
          channel,
          installKind,
          restarted: false,
          userAction,
          error: userAction.summary,
          durationMs: Date.now() - startedAt,
        };
      }

      const expectedPkgMgr = installKind === "rpm" ? "dnf" : "apt-get";
      if (pkgMgr !== expectedPkgMgr) {
        const installCmd = `rex server install --package --channel ${channel} ${target}`;
        const userAction: RexUserAction = {
          title: `Unsupported package manager for automatic Rex upgrade on ${machine.alias}`,
          reason: "unsupported_platform",
          summary: `Remote ${machine.alias} has ${installKind.toUpperCase()} Rex installed, but "${expectedPkgMgr}" was not found (detected: ${pkgMgr}).`,
          steps: [
            `Upgrade Rex manually on ${machine.alias} to ${localNorm ?? "local version"} (${channel}): ${REX_INSTALL_DOCS_URL}`,
            `Or run from the local hub: ${installCmd}`,
            `Restart remote Rex: ${rexServiceActive ? "systemctl --user restart --no-block rex.service" : "rex server stop && rex server start"}`,
          ],
          command: installCmd,
        };
        logger.warn?.("rex_sync_unsupported_pkg_mgr", { alias: machine.alias, installKind, pkgMgr });
        return {
          ok: false,
          alias: machine.alias,
          target,
          status: "user_action_required",
          reason: "unsupported_platform",
          localVersion: localNorm,
          remoteVersionBefore: remoteNormBefore,
          remoteVersionAfter: remoteNormBefore,
          channel,
          installKind,
          restarted: false,
          userAction,
          error: userAction.summary,
          durationMs: Date.now() - startedAt,
        };
      }

      const sudoPrefix = isRoot ? "" : "sudo -n ";
      if (remoteChannel !== channel && hasDownloader !== "none") {
        upgradeScript = buildInstallerDownloadAndExecLines(
          channel,
          `${sudoPrefix}sh`,
          "",
          'rex version 2>/dev/null || true',
        );
      } else if (installKind === "rpm") {
        upgradeScript = [
          "set -eu",
          `${sudoPrefix}dnf upgrade -y --refresh rex`,
          ...buildPostUpgradeVersionLines('rex version 2>/dev/null || true'),
        ].join("\n");
      } else {
        upgradeScript = [
          "set -eu",
          `${sudoPrefix}apt-get update`,
          `${sudoPrefix}apt-get install -y rex`,
          ...buildPostUpgradeVersionLines('rex version 2>/dev/null || true'),
        ].join("\n");
      }
    } else {
      const installCmd = `rex server install --channel ${channel} ${target}`;
      const userAction: RexUserAction = {
        title: `Manual Rex upgrade required on ${machine.alias}`,
        reason: "unsupported_platform",
        summary: `Cannot automatically upgrade Rex on ${machine.alias} (os=${remoteOs || "unknown"}, bin=${remoteRexBin || "unknown"}, install=${installKind}).`,
        steps: [
          `Upgrade Rex on ${machine.alias} to ${localNorm ?? "local version"} (${channel}): ${REX_INSTALL_DOCS_URL}`,
          `Or run from the local hub: ${installCmd}`,
          `Restart remote Rex: ${rexServiceActive ? "systemctl --user restart --no-block rex.service" : "rex server stop && rex server start"}`,
        ],
        command: installCmd,
      };
      logger.warn?.("rex_sync_unsupported_install_kind", { alias: machine.alias, remoteOs, remoteRexBin, installKind });
      return {
        ok: false,
        alias: machine.alias,
        target,
        status: "user_action_required",
        reason: "unsupported_platform",
        localVersion: localNorm,
        remoteVersionBefore: remoteNormBefore,
        remoteVersionAfter: remoteNormBefore,
        channel,
        installKind,
        restarted: false,
        userAction,
        error: userAction.summary,
        durationMs: Date.now() - startedAt,
      };
    }

    const upgradeRes = await rexExecScript(
      machine,
      upgradeScript,
      { label: `rex-upgrade-${machine.alias}`, timeoutMs },
      deps,
    );
    if (!upgradeRes.ok) {
      logger.error?.("rex_sync_upgrade_failed", {
        alias: machine.alias,
        target,
        installKind,
        exitCode: upgradeRes.exitCode,
        error: upgradeRes.error,
      });
      return {
        ok: false,
        alias: machine.alias,
        target,
        status: "failed",
        reason: "upgrade_failed",
        localVersion: localNorm,
        remoteVersionBefore: remoteNormBefore,
        remoteVersionAfter: remoteNormBefore,
        channel,
        installKind,
        restarted: false,
        userAction: null,
        error: upgradeRes.error,
        durationMs: Date.now() - startedAt,
      };
    }

    const upgradeKv = parseKeyValues(upgradeRes.stdout);
    const newDiskParsed = parseRexVersionOutput(
      [upgradeKv.get("NEW_REX_VER") ?? "", upgradeKv.get("NEW_REX_API") ?? ""].filter(Boolean).join("\n"),
    );
    const diskAfter = normalizeRexVersion(upgradeKv.get("NEW_REX_VER"));
    const diskCompat = evaluateRexApiCompatibility(local, newDiskParsed.apiRev);
    if (diskCompat === "compatible") {
      if (localNorm && diskAfter && diskAfter !== localNorm) {
        logger.debug?.("rex_sync_disk_version_diff_api_compatible", {
          alias: machine.alias,
          target,
          localVersion: localNorm,
          actualOnDisk: diskAfter,
          localApiRev: local.apiRev,
          localSupportedApiMin: local.supportedApiMin,
          localSupportedApiMax: local.supportedApiMax,
          remoteApiRev: newDiskParsed.apiRev,
          installKind,
        });
      }
      expectedDiskVer = diskAfter ?? localNorm;
    } else if (diskCompat === "local_outdated") {
      const upgradeChannel = diskAfter ? inferRexReleaseChannel(diskAfter) : channel;
      const userAction = buildLocalOutdatedUserAction({
        target,
        alias: machine.alias,
        localVersion: localNorm,
        localSupportedApiMin: local.supportedApiMin!,
        localSupportedApiMax: local.supportedApiMax!,
        remoteVersion: diskAfter,
        remoteApiRev: newDiskParsed.apiRev!,
        channel: upgradeChannel,
        context: "sync_upstream_ahead",
      });
      logger.warn?.("rex_sync_local_outdated", {
        alias: machine.alias,
        target,
        localVersion: localNorm,
        localApiRev: local.apiRev,
        localSupportedApiMin: local.supportedApiMin,
        localSupportedApiMax: local.supportedApiMax,
        actualOnDisk: diskAfter,
        remoteApiRev: newDiskParsed.apiRev,
        installKind,
        channel: upgradeChannel,
        context: "sync_upstream_ahead",
      });
      return {
        ok: false,
        alias: machine.alias,
        target,
        status: "user_action_required",
        reason: "local_outdated",
        localVersion: localNorm,
        remoteVersionBefore: remoteNormBefore,
        remoteVersionAfter: diskAfter,
        channel,
        installKind,
        restarted: false,
        userAction,
        error: userAction.summary,
        durationMs: Date.now() - startedAt,
      };
    } else if (
      diskCompat === "remote_outdated" ||
      (diskCompat === "unknown" && localNorm && (!diskAfter || diskAfter !== localNorm))
    ) {
      const installCmd = `rex server install --channel ${channel} ${target}`;
      const userAction: RexUserAction = {
        title: `On-disk Rex version still mismatches on ${machine.alias}`,
        reason: "version_still_mismatched",
        summary: `Upgrade completed on ${machine.alias}, but on-disk Rex version is "${diskAfter ?? "unknown"}" instead of local "${localNorm}" (${channel}). Skipping restart.`,
        steps: [
          `Check which Rex binary is first on PATH on ${machine.alias}: command -v rex && rex version`,
          `Run from the local hub: ${installCmd}`,
          `Verify both ends match: rex -S ${target} whoami --json`,
        ],
        command: installCmd,
      };
      logger.warn?.("rex_sync_disk_version_mismatch", {
        alias: machine.alias,
        target,
        expected: localNorm,
        actualOnDisk: diskAfter,
        remoteApiRev: newDiskParsed.apiRev,
        installKind,
      });
      return {
        ok: false,
        alias: machine.alias,
        target,
        status: "failed",
        reason: "version_still_mismatched",
        localVersion: localNorm,
        remoteVersionBefore: remoteNormBefore,
        remoteVersionAfter: diskAfter,
        channel,
        installKind,
        restarted: false,
        userAction,
        error: userAction.summary,
        durationMs: Date.now() - startedAt,
      };
    }
  }

  // Binary on disk now matches local version. Perform cgroup-safe systemd restart when available.
  const canSystemdRestart = rexServiceActive || (hasSystemctl && hasSystemdRun);
  if (!canSystemdRestart) {
    const manualCmd = "rex server stop && rex server start";
    const userAction: RexUserAction = {
      title: `Manual Rex server restart required on ${machine.alias}`,
      reason: "manual_restart_required",
      summary: `Rex ${localNorm ?? ""} is installed on disk on ${machine.alias}, but user systemd (systemctl --user) is unavailable so Rex cannot safely restart itself from inside a Rex session.`,
      steps: [
        `Connect to ${machine.alias} (${machine.user}@${machine.host}) outside of Rex.`,
        `Restart the Rex server: ${manualCmd}`,
        `Verify both ends match: rex -S ${target} whoami --json`,
      ],
      command: manualCmd,
    };
    logger.warn?.("rex_sync_manual_restart_required", {
      alias: machine.alias,
      target,
      hasSystemctl,
      rexServiceActive,
      hasSystemdRun,
    });
    return {
      ok: false,
      alias: machine.alias,
      target,
      status: "restart_required",
      reason: "manual_restart_required",
      localVersion: localNorm,
      remoteVersionBefore: remoteNormBefore,
      remoteVersionAfter: remoteNormBefore,
      channel,
      installKind,
      restarted: false,
      userAction,
      error: userAction.summary,
      durationMs: Date.now() - startedAt,
    };
  }

  const rexRestartBin = shellQuotePosix(remoteRexRealBin || remoteRexBin || "rex");
  const fallbackStopStart = `${rexRestartBin} server stop && ${rexRestartBin} server start`;
  const restartCmd = rexServiceActive
    ? "systemctl --user restart --no-block rex.service"
    : `systemd-run --user --no-block --property=KillMode=process sh -c ${shellQuotePosix(fallbackStopStart)}`;

  logger.info?.("rex_sync_restart_triggering", {
    alias: machine.alias,
    target,
    restartCmd,
    rexServiceActive,
    forceRestart: opts.forceRestart === true,
  });

  const restartRes = await rexExecScript(
    machine,
    restartCmd,
    { label: `rex-restart-${machine.alias}`, captureOutput: false, timeoutMs: Math.min(timeoutMs, 15_000) },
    deps,
  );
  if (!restartRes.ok) {
    // Non-blocking systemd restart may drop the Rex connection right as the unit stops;
    // still poll whoami --json before treating it as a failure.
    logger.debug?.("rex_sync_restart_exec_nonzero", {
      alias: machine.alias,
      target,
      exitCode: restartRes.exitCode,
      stderr: restartRes.stderr.slice(0, 200),
    });
  }

  // Poll probeRemoteRex() until the restarted remote server reports matching version.
  const deadline = Date.now() + restartPollTimeoutMs;
  let lastSeenRemoteVer: string | null = remoteNormBefore;
  let attempts = 0;
  for (;;) {
    attempts++;
    if (attempts > 1 && pollIntervalMs > 0) {
      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }
    const polled = await probeRemoteRex(machine, deps);
    if (polled.ok) {
      const polledNorm = normalizeRexVersion(polled.version);
      lastSeenRemoteVer = polledNorm;
      const exactMatch = Boolean(localNorm && polledNorm && polledNorm === localNorm);
      const compatibleUpgradedMatch = Boolean(
        evaluateRexApiCompatibility(local, polled.apiRev) === "compatible" &&
          polledNorm &&
          expectedDiskVer &&
          polledNorm === expectedDiskVer,
      );
      if (exactMatch || compatibleUpgradedMatch) {
        logger.info?.("rex_sync_completed", {
          alias: machine.alias,
          target,
          localVersion: localNorm,
          remoteVersionBefore: remoteNormBefore,
          remoteVersionAfter: polledNorm,
          remoteApiRev: polled.apiRev,
          installKind,
          attempts,
          durationMs: Date.now() - startedAt,
        });
        return {
          ok: true,
          alias: machine.alias,
          target,
          status: "synced",
          reason: "synced",
          localVersion: localNorm,
          remoteVersionBefore: remoteNormBefore,
          remoteVersionAfter: polledNorm,
          channel,
          installKind,
          restarted: true,
          userAction: null,
          error: null,
          durationMs: Date.now() - startedAt,
        };
      }
    }
    if (Date.now() >= deadline) break;
    if (attempts === 1 && pollIntervalMs > 0) {
      await new Promise((r) => setTimeout(r, Math.min(pollIntervalMs, 300)));
    }
  }

  const manualCmd = rexServiceActive
    ? "systemctl --user restart --no-block rex.service"
    : "rex server stop && rex server start";
  const userAction: RexUserAction = {
    title: `Rex restart verification timed out on ${machine.alias}`,
    reason: "restart_failed",
    summary: `Triggered "${restartCmd}" on ${machine.alias}, but remote whoami --json did not report Rex ${localNorm ?? ""} within ${restartPollTimeoutMs}ms (last seen: ${lastSeenRemoteVer ?? "unreachable"}).`,
    steps: [
      `Check remote Rex service status on ${machine.alias}: systemctl --user status rex.service`,
      `Restart manually if needed: ${manualCmd}`,
      `Verify both ends match: rex -S ${target} whoami --json`,
    ],
    command: manualCmd,
  };
  logger.error?.("rex_sync_restart_poll_timeout", {
    alias: machine.alias,
    target,
    expected: localNorm,
    lastSeenRemoteVer,
    attempts,
    restartPollTimeoutMs,
  });
  return {
    ok: false,
    alias: machine.alias,
    target,
    status: "failed",
    reason: "restart_failed",
    localVersion: localNorm,
    remoteVersionBefore: remoteNormBefore,
    remoteVersionAfter: lastSeenRemoteVer,
    channel,
    installKind,
    restarted: true,
    userAction,
    error: userAction.summary,
    durationMs: Date.now() - startedAt,
  };
}
