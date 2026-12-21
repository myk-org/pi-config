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
 * - **Zero secrets in `rex --env`:** Rex persists terminal `--env` values. Secret values
 *   (`PI_WS_TOKEN`, `PI_WS_REMOTE_TOKEN`, `GITHUB_TOKEN`, etc.) are NEVER passed via
 *   `rex --env` — they are transferred via `0o600` temp files (`rex cp`) and deleted
 *   immediately on launch.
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
  parseRemoteWsUrl,
  shellQuotePosix,
  validateExplicitRemotePodmanImage,
  type BuildRemoteAttachOptions,
  type ProvisionRemoteHubConfigResult,
  type RemoteMachineBackend,
  type RemoteMachineProbeResult,
  type RemoteMachineProbeVersions,
  type RemoteMachineRecord,
  type RemoteMachineRexStatus,
  type RemoteMachinesLogger,
  type RexMissingEnd,
  type SyncRemotePodmanImageResult,
} from "./remote-machines.js";
import {
  parsePeerImageLines,
  resolvePackageRoot,
  resolveTargetPeerImageAsync,
  type TargetPeerImage,
} from "./podman-image-target.js";

const defaultLog = createLogger("rex-remote");

export const REX_INSTALL_DOCS_URL = "https://www.superlogical.com/rex/docs/installation";
export const REX_DEFAULT_BIN = "rex";
export const DEFAULT_REX_TIMEOUT_MS = 20_000;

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
  opts?: { stdin?: string | Buffer; timeoutMs?: number; env?: NodeJS.ProcessEnv; maxBuffer?: number },
) => Promise<RexExecResult>;

export interface RexDeps {
  rexBin?: string;
  runRex?: RexRunner;
  timeoutMs?: number;
  logger?: RemoteMachinesLogger;
  env?: NodeJS.ProcessEnv;
}

export interface RexLocalProbeResult {
  ok: boolean;
  version: string | null;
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

/**
 * Format a loud, actionable Rex failure message.
 * Always includes the exact command, exit code, stderr, missing-end diagnosis, and both-ends install steps.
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
    `\`rex server\` is required on BOTH ends for remote machines (installing \`rex server\` brings the \`rex\` CLI):`,
    `  - Local hub \`rex server\`: ${REX_INSTALL_DOCS_URL}`,
    `  - Remote \`rex server\`: ${remoteInstallCmd}`,
  ];
  return lines.join("\n");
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
  allowedBearerToken: string;
  targetHost?: string;
}): Promise<ScopedRexHubProxyHandle> {
  const targetHost = opts.targetHost ?? "127.0.0.1";
  const targetPort = opts.targetPort;
  const allowedToken = opts.allowedBearerToken.trim();
  if (!allowedToken) {
    throw new Error("createScopedRexHubProxy requires a non-empty allowedBearerToken");
  }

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
        headers: { Host: `${targetHost}:${targetPort}` },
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

    if (pathname !== "/ws/peer" || !timingSafeBearerMatch(req.headers.authorization, allowedToken)) {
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
      const headerLines: string[] = [`GET /ws/peer HTTP/1.1`, `Host: ${targetHost}:${targetPort}`];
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
  opts: { stdin?: string | Buffer; timeoutMs?: number; env?: NodeJS.ProcessEnv; maxBuffer?: number } = {},
): Promise<RexExecResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_REX_TIMEOUT_MS;
  const maxBytes = opts.maxBuffer ?? 2 * 1024 * 1024;
  return new Promise((resolve) => {
    const child = spawn(bin, [...args], {
      stdio: ["pipe", "pipe", "pipe"],
      env: opts.env ?? process.env,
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
  const log = deps.logger ?? defaultLog;
  log.debug?.("rex_local_probe", { ok, version: firstLine, exitCode, notFound, wrongBinary });
  return {
    ok,
    version: ok ? firstLine : null,
    command,
    exitCode,
    stderr,
    notFound,
  };
}

/** Probe whether the remote machine runs `rex server` (`rex -S ssh://<target> whoami --json`). */
export async function probeRemoteRex(
  machine: Pick<RemoteMachineRecord, "user" | "host" | "port" | "identityFile">,
  deps: RexDeps = {},
): Promise<RexRemoteProbeResult> {
  const bin = deps.rexBin ?? REX_DEFAULT_BIN;
  const runRex = deps.runRex ?? defaultRunRex;
  const target = formatRexSshTarget(machine);
  const args = ["-S", target, "whoami", "--json"] as const;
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
  const serverId =
    (typeof parsed?.instance_id === "string" && parsed.instance_id.trim()) ||
    (typeof parsed?.host_id === "string" && parsed.host_id.trim()) ||
    (typeof parsed?.server_id === "string" && parsed.server_id.trim()) ||
    (typeof serverObj?.id === "string" && serverObj.id.trim()) ||
    (typeof parsed?.id === "string" && parsed.id.trim()) ||
    null;
  const log = deps.logger ?? defaultLog;
  log.debug?.("rex_remote_probe", { target, ok, version, apiRev, exitCode: res.exitCode });
  return {
    ok,
    target,
    version,
    apiRev,
    serverId,
    command,
    exitCode: res.exitCode,
    stderr: res.stderr.trim(),
    notFound: Boolean(res.notFound),
  };
}

/**
 * Verify Rex is installed and reachable on BOTH ends:
 * 1. Local hub `rex version`
 * 2. Remote machine `rex -S ssh://<target> whoami --json`
 *
 * Never falls back to SSH. Returns structured missing-end diagnosis (`none | local | remote | both`)
 * and an actionable error string on failure.
 */
export async function probeRexBothEnds(
  machine: Pick<RemoteMachineRecord, "user" | "host" | "port" | "identityFile">,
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
      return {
        ok: true,
        target,
        localOk: true,
        remoteOk: true,
        missing: "none",
        localVersion: local.version,
        remoteVersion: remote.version,
        apiRev: remote.apiRev,
        command: remote.command,
        exitCode: 0,
        stderr: "",
        error: null,
      };
    }
    const missing: RexMissingEnd = "remote";
    const error = formatRexFailureMessage({
      action: "remote server probe (whoami)",
      target,
      command: remote.command,
      exitCode: remote.exitCode,
      stderr: remote.stderr || "Remote rex server did not respond to whoami --json",
      missing,
    });
    (deps.logger ?? defaultLog).warn?.("rex_both_ends_remote_missing", {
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
    command: local.command,
    exitCode: local.exitCode,
    stderr: local.stderr,
    error,
  };
}

// ── Rex Block Operations (run / capture / process / close / cp) ─────

/** Build argv for `rex -S ssh://<target> run ... -- <command...>`. Enforces zero `--env` flags. */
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

/** Launch a command in a remote Rex block (`rex -S ssh://<target> run --focus=false --keep-open --json -- ...`). */
export async function rexRunBlock(
  machine: Pick<RemoteMachineRecord, "user" | "host" | "port" | "identityFile">,
  command: readonly string[],
  opts: RexRunOptions = {},
  deps: RexDeps = {},
): Promise<RexRunResult> {
  const bin = deps.rexBin ?? REX_DEFAULT_BIN;
  const runRex = deps.runRex ?? defaultRunRex;
  const target = formatRexSshTarget(machine);
  const args = buildRexRunArgs(machine, command, opts);
  const displayCmd = formatRexCommand(bin, args);

  const res = await withRexIdentityFileEnv(machine, deps.env, (env) =>
    runRex(bin, args, {
      timeoutMs: opts.timeoutMs ?? deps.timeoutMs ?? DEFAULT_REX_TIMEOUT_MS,
      env,
    }),
  );
  const parsed = parseFirstJsonObject(res.stdout);
  const blockId = extractRexBlockId(parsed);

  if (res.exitCode !== 0 || res.notFound || !blockId) {
    const missing: RexMissingEnd | undefined = res.notFound ? "local" : undefined;
    const stderr =
      res.stderr.trim() ||
      (!blockId && res.exitCode === 0
        ? `Missing block_id/block_ids in rex run --json output: ${res.stdout.slice(0, 200)}`
        : "");
    return {
      ok: false,
      command: displayCmd,
      exitCode: res.exitCode === 0 ? 1 : res.exitCode,
      stderr,
      error: formatRexFailureMessage({
        action: "run",
        target,
        command: displayCmd,
        exitCode: res.exitCode === 0 ? 1 : res.exitCode,
        stderr,
        missing,
      }),
    };
  }

  const sessionId =
    (typeof parsed?.session_id === "string" && parsed.session_id.trim()) ||
    (typeof parsed?.sessionId === "string" && parsed.sessionId.trim()) ||
    null;
  const windowId =
    (typeof parsed?.window_id === "string" && parsed.window_id.trim()) ||
    (typeof parsed?.windowId === "string" && parsed.windowId.trim()) ||
    null;

  (deps.logger ?? defaultLog).info?.("rex_block_started", {
    target,
    blockId,
    label: opts.label ?? null,
    keepOpen: opts.keepOpen !== false,
  });
  return {
    ok: true,
    blockId,
    sessionId,
    windowId,
    raw: parsed ?? {},
    command: displayCmd,
    exitCode: res.exitCode,
  };
}

/** Capture live screen + scrollback of a remote Rex block (`rex -S ssh://<target> capture -b <blockId> --trim`). */
export async function rexCaptureBlock(
  machine: Pick<RemoteMachineRecord, "user" | "host" | "port" | "identityFile">,
  blockId: string,
  opts: { tailLines?: number; timeoutMs?: number } = {},
  deps: RexDeps = {},
): Promise<RexCaptureResult> {
  const safeBlock = validateBlockId(blockId);
  const bin = deps.rexBin ?? REX_DEFAULT_BIN;
  const runRex = deps.runRex ?? defaultRunRex;
  const target = formatRexSshTarget(machine);
  const args = ["-S", target, "capture", "-b", safeBlock, "--trim"];
  const displayCmd = formatRexCommand(bin, args);

  const res = await withRexIdentityFileEnv(machine, deps.env, (env) =>
    runRex(bin, args, {
      timeoutMs: opts.timeoutMs ?? deps.timeoutMs ?? 12_000,
      env,
      maxBuffer: 4 * 1024 * 1024,
    }),
  );
  if (res.exitCode !== 0 || res.notFound) {
    return {
      ok: false,
      command: displayCmd,
      exitCode: res.exitCode,
      stderr: res.stderr.trim(),
      error: formatRexFailureMessage({
        action: `capture (${safeBlock})`,
        target,
        command: displayCmd,
        exitCode: res.exitCode,
        stderr: res.stderr.trim(),
        missing: res.notFound ? "local" : undefined,
      }),
    };
  }
  const allLines = res.stdout.replace(/\r\n/g, "\n").split("\n");
  // Drop trailing single newline split artifact
  if (allLines.length > 0 && allLines[allLines.length - 1] === "") {
    allLines.pop();
  }
  const lines =
    typeof opts.tailLines === "number" && Number.isInteger(opts.tailLines) && opts.tailLines > 0
      ? allLines.slice(-opts.tailLines)
      : allLines;
  return {
    ok: true,
    text: lines.join("\n"),
    lines,
    command: displayCmd,
  };
}

/** Query live process & `last_exit` status of a remote Rex block (`rex -S ssh://<target> block call -b <blockId> process`). */
export async function rexBlockProcessStatus(
  machine: Pick<RemoteMachineRecord, "user" | "host" | "port" | "identityFile">,
  blockId: string,
  deps: RexDeps = {},
): Promise<RexProcessStatus | RexProcessStatusError> {
  const safeBlock = validateBlockId(blockId);
  const bin = deps.rexBin ?? REX_DEFAULT_BIN;
  const runRex = deps.runRex ?? defaultRunRex;
  const target = formatRexSshTarget(machine);
  const args = ["-S", target, "block", "call", "-b", safeBlock, "process"];
  const displayCmd = formatRexCommand(bin, args);

  const res = await withRexIdentityFileEnv(machine, deps.env, (env) =>
    runRex(bin, args, {
      timeoutMs: deps.timeoutMs ?? 10_000,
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
        action: `block call process (${safeBlock})`,
        target,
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
        target,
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
 * 1. Sends `rex -S ssh://<target> send-key -b <blockId> ctrl+c` (unless `sendCtrlC: false`)
 * 2. Closes the block via `rex -S ssh://<target> block close <blockId>`
 */
export async function rexCloseBlock(
  machine: Pick<RemoteMachineRecord, "user" | "host" | "port" | "identityFile">,
  blockId: string,
  opts: { sendCtrlC?: boolean; ctrlCDelayMs?: number } = {},
  deps: RexDeps = {},
): Promise<RexCloseResult> {
  const safeBlock = validateBlockId(blockId);
  const bin = deps.rexBin ?? REX_DEFAULT_BIN;
  const runRex = deps.runRex ?? defaultRunRex;
  const target = formatRexSshTarget(machine);
  let ctrlCSent = false;

  return await withRexIdentityFileEnv(machine, deps.env, async (env) => {
    if (opts.sendCtrlC !== false) {
      const keyArgs = ["-S", target, "send-key", "-b", safeBlock, "ctrl+c"];
      const keyRes = await runRex(bin, keyArgs, { timeoutMs: deps.timeoutMs ?? 8_000, env });
      ctrlCSent = keyRes.exitCode === 0 && !keyRes.notFound;
      if (ctrlCSent && (opts.ctrlCDelayMs ?? 0) > 0) {
        await new Promise((r) => setTimeout(r, opts.ctrlCDelayMs));
      }
    }

    const closeArgs = ["-S", target, "block", "close", safeBlock];
    const closeCmd = formatRexCommand(bin, closeArgs);
    const closeRes = await runRex(bin, closeArgs, { timeoutMs: deps.timeoutMs ?? 10_000, env });
    if (closeRes.exitCode !== 0 || closeRes.notFound) {
      return {
        ok: false,
        ctrlCSent,
        command: closeCmd,
        exitCode: closeRes.exitCode,
        stderr: closeRes.stderr.trim(),
        error: formatRexFailureMessage({
          action: `block close (${safeBlock})`,
          target,
          command: closeCmd,
          exitCode: closeRes.exitCode,
          stderr: closeRes.stderr.trim(),
          missing: closeRes.notFound ? "local" : undefined,
        }),
      };
    }
    (deps.logger ?? defaultLog).info?.("rex_block_closed", { target, blockId: safeBlock, ctrlCSent });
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
 * Copy files or directories to a remote machine via `rex -S ssh://<target> cp [-r] <local...> :<remoteDest>`.
 * Preserves POSIX file modes (including `0o600` for secret/config files) without placing contents in argv or `--env`.
 */
export async function rexCopyToRemote(
  machine: Pick<RemoteMachineRecord, "user" | "host" | "port" | "identityFile">,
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
  const target = formatRexSshTarget(machine);
  const remoteArg = dest.startsWith(":") ? dest : `:${dest}`;
  const args = ["-S", target, "cp", ...(opts.recursive ? ["-r"] : []), ...localPaths, remoteArg];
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
        target,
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
 * Run a one-shot POSIX `/bin/sh` script on a remote machine via Rex:
 * 1. Launches `rex -S ssh://<target> run --focus=false --keep-open --wait --json -- /bin/sh -c <script>`
 * 2. Requires a valid `blockId` and captures output via `rex capture -b <blockId> --trim` (failing loud if capture fails)
 * 3. Closes the ephemeral block via `rex block close <blockId>`
 */
export async function rexExecScript(
  machine: Pick<RemoteMachineRecord, "user" | "host" | "port" | "identityFile">,
  script: string,
  opts: { label?: string; timeoutMs?: number; captureOutput?: boolean } = {},
  deps: RexDeps = {},
): Promise<
  | { ok: true; stdout: string; command: string; blockId: string }
  | { ok: false; stdout: string; stderr: string; exitCode: number; command: string; error: string }
> {
  const bin = deps.rexBin ?? REX_DEFAULT_BIN;
  const runRex = deps.runRex ?? defaultRunRex;
  const target = formatRexSshTarget(machine);
  const args = buildRexRunArgs(machine, ["/bin/sh", "-c", script], {
    focus: false,
    keepOpen: true,
    wait: true,
    label: opts.label,
    shell: "none",
  });
  const displayCmd = formatRexCommand(bin, args);
  const res = await withRexIdentityFileEnv(machine, deps.env, (env) =>
    runRex(bin, args, {
      timeoutMs: opts.timeoutMs ?? deps.timeoutMs ?? DEFAULT_REX_TIMEOUT_MS,
      env,
    }),
  );
  const parsed = parseFirstJsonObject(res.stdout);
  const rawBlockId = extractRexBlockId(parsed);
  const blockId = SAFE_BLOCK_ID_RE.test(rawBlockId) ? rawBlockId : "";

  let capturedText = "";
  let captureError: { exitCode: number; stderr: string; error: string } | null = null;
  try {
    if (blockId && opts.captureOutput !== false) {
      const cap = await rexCaptureBlock(machine, blockId, { timeoutMs: 10_000 }, deps);
      if (cap.ok) {
        capturedText = cap.text;
      } else {
        captureError = { exitCode: cap.exitCode, stderr: cap.stderr, error: cap.error };
      }
    }
  } finally {
    if (blockId) {
      await rexCloseBlock(machine, blockId, { sendCtrlC: false }, deps).catch(() => {});
    }
  }

  if (res.exitCode !== 0 || res.notFound) {
    const stderrDetail = res.stderr.trim() || capturedText.trim();
    return {
      ok: false,
      stdout: capturedText,
      stderr: stderrDetail,
      exitCode: res.exitCode,
      command: displayCmd,
      error: formatRexFailureMessage({
        action: opts.label ? `exec (${opts.label})` : "exec",
        target,
        command: displayCmd,
        exitCode: res.exitCode,
        stderr: stderrDetail,
        missing: res.notFound ? "local" : undefined,
      }),
    };
  }

  if (!blockId) {
    const detail = `Missing or invalid block_id in rex run --wait --json output: ${res.stdout.slice(0, 200)}`;
    return {
      ok: false,
      stdout: "",
      stderr: detail,
      exitCode: 1,
      command: displayCmd,
      error: formatRexFailureMessage({
        action: opts.label ? `exec (${opts.label})` : "exec",
        target,
        command: displayCmd,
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
      command: displayCmd,
      error: captureError.error,
    };
  }

  return { ok: true, stdout: capturedText, command: displayCmd, blockId };
}

// ── Rex Reverse Hub Tunnel (`rex forward share`) ────────────────────

export interface StartRexForwardOptions {
  /** Bind address on remote server (`"127.0.0.1"` for native, `"*"` for Podman containers). */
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
 *   `rex -S ssh://<target> forward share --bind <bindAddress> http://127.0.0.1:<port>`
 *
 * When `opts.allowedBearerToken` is supplied (required for `--bind '*'`), fronts the local
 * `pi-ws-server` with `createScopedRexHubProxy` so remote network clients can NEVER gain
 * unauthenticated loopback access to hub admin/control-plane routes.
 */
export async function startRexForwardShare(
  machine: Pick<RemoteMachineRecord, "user" | "host" | "port" | "backend" | "identityFile">,
  localHubPort: number,
  opts: StartRexForwardOptions = {},
  deps: RexDeps = {},
): Promise<RexForwardHandle> {
  if (!Number.isInteger(localHubPort) || localHubPort < 1 || localHubPort > 65535) {
    throw new Error(`Invalid local hub port for rex forward share: ${localHubPort}`);
  }
  const bin = deps.rexBin ?? REX_DEFAULT_BIN;
  const target = formatRexSshTarget(machine);
  const bindAddress = opts.bindAddress ?? (machine.backend === "podman" ? "*" : "127.0.0.1");
  const localHost = opts.localHubHost ?? "127.0.0.1";
  const bearerToken = typeof opts.allowedBearerToken === "string" ? opts.allowedBearerToken.trim() : "";

  if (bindAddress !== "127.0.0.1" && !bearerToken && !opts.spawnForward) {
    throw new Error(
      `Refusing to start rex forward share with --bind ${bindAddress} without allowedBearerToken (would expose loopback pi-ws-server without auth).`,
    );
  }

  let scopedProxy: ScopedRexHubProxyHandle | null = null;
  let forwardTargetPort = localHubPort;
  if (bearerToken) {
    scopedProxy = await createScopedRexHubProxy({
      targetHost: localHost,
      targetPort: localHubPort,
      allowedBearerToken: bearerToken,
    });
    forwardTargetPort = scopedProxy.port;
  }

  const localUrl = `http://${localHost}:${forwardTargetPort}`;
  const args = ["-S", target, "forward", "share", "--bind", bindAddress, localUrl];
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

    const cleanup = () => {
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
            target,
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
        target,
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
  machine: Pick<RemoteMachineRecord, "host" | "port" | "user" | "backend">,
  opts: BuildRexAttachPlanOptions = {},
): RexAttachPlan {
  const target = formatRexSshTarget(machine);
  const remoteRexArgs: string[] = ["-S", target, "run", "--focus=true"];

  if (machine.backend === "podman") {
    const container = (opts.containerName ?? "").trim();
    if (!container || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(container)) {
      throw new Error(`Invalid container name for podman Rex attach: "${opts.containerName ?? ""}"`);
    }
    remoteRexArgs.push("--", "podman", "exec", "-it", container, "bash");
  } else {
    const ws = (opts.workspaceDir ?? "").trim();
    if (ws && !CONTROL_CHAR_RE.test(ws)) {
      remoteRexArgs.push("--cwd", ws);
    }
    remoteRexArgs.push("--", "/bin/sh", "-l");
  }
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

function extractSemverToken(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const match = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(raw);
  return match ? match[1]! : null;
}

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
  backend: RemoteMachineBackend,
  hubProbeUrl: string,
  podmanImage: string,
  skipDirectHubCheck: boolean,
): string {
  const quotedUrl = shellQuotePosix(hubProbeUrl);
  const quotedImage = shellQuotePosix(podmanImage);
  const backendLines =
    backend === "podman"
      ? [
          'printf "PODMAN_VER=%s\\n" "$(podman --version 2>/dev/null | head -n 1 || true)"',
          `if command -v podman >/dev/null 2>&1 && podman image exists ${quotedImage} >/dev/null 2>&1; then printf "PODMAN_IMAGE_OK=1\\n"; else printf "PODMAN_IMAGE_OK=0\\n"; fi`,
          'if command -v podman >/dev/null 2>&1; then printf "REMOTE_IMAGES=%s\\n" "$(podman images --format \'{{.Repository}}:{{.Tag}}\' localhost/pi-peer 2>/dev/null | tr \'\\r\\n\' \',\' | sed \'s/,$//\')"; fi',
        ]
      : [
          'printf "NODE_VER=%s\\n" "$(node -v 2>/dev/null | head -n 1 || true)"',
          'printf "PI_VER=%s\\n" "$(pi --version 2>/dev/null | head -n 1 || true)"',
          'printf "GIT_VER=%s\\n" "$(git --version 2>/dev/null | head -n 1 || true)"',
          'printf "UV_VER=%s\\n" "$(uv --version 2>/dev/null | head -n 1 || true)"',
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
 * 1. Verifies BOTH local `rex` CLI and remote `rex server` (`whoami --json`).
 * 2. Verifies remote runtime tools (`podman` + image, or `node`/`pi`/`git`/`uv`).
 * 3. Verifies reverse hub connectivity (allowing loopback hub via Rex `forward share` reverse tunneling).
 */
export async function probeRemoteMachineViaRex(
  machine: RemoteMachineRecord,
  hubProbeUrl: string,
  deps: RexDeps & { minPiVersion?: string; podmanImage?: string } = {},
): Promise<RemoteMachineProbeResult> {
  const startedAt = Date.now();
  const minPiVersion = deps.minPiVersion ?? REMOTE_MIN_PI_VERSION;
  const podmanImage = (deps.podmanImage || "").trim();
  const versions: RemoteMachineProbeVersions = {};
  const errors: string[] = [];

  const bothEnds = await probeRexBothEnds(machine, deps);
  if (!bothEnds.ok) {
    return {
      ok: false,
      alias: machine.alias,
      backend: machine.backend,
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

  if (machine.backend === "podman" && !podmanImage) {
    return {
      ok: false,
      alias: machine.alias,
      backend: machine.backend,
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

  const probeScript = buildRexRemoteProbeScript(machine.backend, hubProbeUrl, podmanImage, isLoopbackHub);
  const execRes = await rexExecScript(machine, probeScript, { label: `probe-${machine.alias}` }, deps);
  if (!execRes.ok) {
    errors.push(execRes.error);
    return {
      ok: false,
      alias: machine.alias,
      backend: machine.backend,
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
  if (machine.backend === "podman") {
    const podmanVer = kv.get("PODMAN_VER") || null;
    versions.podman = podmanVer;
    if (!podmanVer) {
      backendOk = false;
      errors.push(`Remote machine "${machine.alias}" (podman backend): "podman" was not found on PATH.`);
    } else if (kv.get("PODMAN_IMAGE_OK") !== "1") {
      backendOk = false;
      errors.push(`Remote machine "${machine.alias}" (podman backend): image "${podmanImage}" not found.`);
    }
  } else {
    versions.node = kv.get("NODE_VER") || null;
    versions.pi = kv.get("PI_VER") || null;
    versions.git = kv.get("GIT_VER") || null;
    versions.uv = kv.get("UV_VER") || null;
    if (!versions.node) {
      backendOk = false;
      errors.push(`Remote machine "${machine.alias}" (native backend): "node" was not found on PATH.`);
    }
    if (!versions.pi) {
      backendOk = false;
      errors.push(
        `Remote machine "${machine.alias}" (native backend): "pi" was not found on PATH (requires >= ${minPiVersion}).`,
      );
    } else if (!extractSemverToken(versions.pi)) {
      backendOk = false;
      errors.push(`Remote machine "${machine.alias}" (native backend): could not parse pi version "${versions.pi}".`);
    }
    if (!versions.git) {
      backendOk = false;
      errors.push(`Remote machine "${machine.alias}" (native backend): "git" was not found on PATH.`);
    }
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
      `Reverse hub probe from "${machine.alias}" to ${hubProbeUrl} failed (rc=${hubRc}). Rex can tunnel loopback hubs via \`rex forward share\`.`,
    );
  }

  const remoteImagesRaw = kv.get("REMOTE_IMAGES") ?? "";
  const remoteImages =
    machine.backend === "podman" && remoteImagesRaw
      ? parsePeerImageLines(remoteImagesRaw.replaceAll(",", "\n"))
      : undefined;

  return {
    ok: backendOk && reverseHubOk && errors.length === 0,
    alias: machine.alias,
    backend: machine.backend,
    rexStatus: bothEnds,
    ...(machine.backend === "podman" && podmanImage
      ? {
          targetImage: podmanImage,
          imagePresent: kv.get("PODMAN_IMAGE_OK") === "1",
          ...(remoteImages ? { remoteImages } : {}),
        }
      : {}),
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

  if (machine.backend !== "podman") {
    return {
      ok: false,
      alias: machine.alias,
      targetImage: null,
      error: `Remote machine "${machine.alias}" uses runtime backend "${machine.backend}", not "podman".`,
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
