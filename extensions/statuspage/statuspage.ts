/**
 * Built-in loopback PR & work Status Page daemon adapter.
 *
 * Thin lifecycle wrapper over `scripts/statuspage/statuspage_server.py` (loopback HTTP+SSE hub):
 * - Lockfile discovery & health probing (`~/.pi/statuspage-server.lock` + `GET /api/health`)
 * - `/statuspage [start|stop|restart|status]` command & `daemon_manage(name="statuspage")` integration
 * - Clickable OSC 8 TUI status bar link (`9b-statuspage` slot via `status-bar.ts`)
 * - Event publication (`statuspage:info`) so PiDash can render a direct repo deep-link
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { hyperlink } from "@earendil-works/pi-tui";
import { resolvePackageRoot } from "../shared/package-root.js";
import {
  registerDaemonCommand,
  remoteActionText,
  subscribeDaemonSettingsChanged,
  waitForDaemon,
  type DaemonAction,
  type DaemonActionResult,
} from "../shared/daemon-manager.js";
import { askHubForServer, type WebServerAction } from "../shared/web-servers.js";
import { hasInteractiveTui, isHeadlessChildSession, isLiveExtensionCtx } from "../shared/live-ctx.js";
import {
  formatHostForUrl,
  isLoopbackBindAddress,
  isWildcardBindAddress,
  normalizeIpAddress,
  parseBindAddress,
  resolveLocalProbeHost,
  resolveReachableUrl,
} from "../shared/lan-host.js";
import { fetchHubPort, resolveHubAddress, resolveRemoteHubHttpTarget } from "../shared/hub-http.js";
import { createLogger } from "../shared/logger.js";
import { findNetworkMount } from "../shared/network-mounts.js";
import { shouldSkipOneshotRegister } from "../shared/oneshot.js";
import {
  clearSettingsCache,
  getRemoteHubConfig,
  getSetting,
  isRemoteHubMode,
  resolveHubBind,
} from "../orchestrator/project-settings.js";
import {
  buildDaemonQrTooltip,
  clearSlot,
  clearSlotTooltip,
  setSlot,
  setSlotTooltip,
} from "../orchestrator/status-bar.js";
import { tryResolveMainCheckoutRoot } from "../orchestrator/utils.js";

const log = createLogger("statuspage");

export const DEFAULT_STATUSPAGE_PORT = 47145;
const HEALTH_PROBE_TIMEOUT_MS = 1000;
const REGISTER_TIMEOUT_MS = 3000;
const STARTUP_WAIT_SECONDS = 30;
const DEFAULT_WATCH_DEBOUNCE_MS = 250;
const DEFAULT_LIVENESS_POLL_MS = 30_000;

export interface StatuspageLockInfo {
  pid: number;
  port: number;
  bind?: string;
  url: string;
  hub: boolean;
  startedAt?: string;
}

export interface StatuspageAutoRefresh {
  enabled: boolean;
  interval_minutes: number;
  running: boolean;
  last_run_at: string;
  next_run_at: string;
  last_error: string;
}

export interface StatuspageHealth {
  ok: boolean;
  status: string;
  port: number;
  bind?: string;
  pid: number | null;
  hub: boolean;
  repos: number;
  auto_refresh?: StatuspageAutoRefresh;
}

export interface StatuspageInfoEvent {
  port: number;
  url: string;
  slug: string | null;
}

export interface StatuspageRemoteRepoEntry {
  slug?: string;
  label?: string;
  /** Hub session ids of the remote Pi sessions that work in this repo. */
  remote_session_ids?: string[];
}

export interface StatuspageRemoteTarget {
  host: string;
  port: number;
  url: string;
}

export interface StatuspageRegisterOptions {
  homeDir?: string;
  lockfilePath?: string;
  probeHealthFn?: (port: number, host?: string) => Promise<StatuspageHealth | null>;
  fetchStatuspageReposFn?: (
    port: number,
    host?: string,
  ) => Promise<StatuspageRemoteRepoEntry[] | null>;
  fetchRemoteStatuspagePortFn?: (
    host: string,
    hubPort: number,
    secure: boolean,
  ) => Promise<number | null>;
  /** Test seam: what is asked of the hub. */
  controlFn?: (action: WebServerAction, opts: { remember: boolean }) => Promise<string | null>;
  registerRepoFn?: (
    port: number,
    repoRoot: string,
    label: string,
    host?: string,
  ) => Promise<{ ok: boolean; slug?: string; url?: string }>;
  waitReadyFn?: (port: number, maxWaitSeconds: number) => Promise<boolean>;
  resolveRepoRootFn?: (cwd: string) => string | null;
  tempRoots?: readonly string[];
  settingsDebounceMs?: number;
  watchDebounceMs?: number;
  livenessPollMs?: number;
  watchDirFn?: (
    dir: string,
    options: { persistent: boolean },
    listener: (eventType: string, filename: string | Buffer | null) => void,
  ) => fs.FSWatcher;
}

/** Resolve path to `~/.pi/statuspage-server.lock`. */
export function resolveStatuspageLockfilePath(homeDir?: string): string {
  const base = homeDir || process.env.HOME || os.homedir();
  return path.join(base, ".pi", "statuspage-server.lock");
}

/** Resolve path to `scripts/statuspage/statuspage_server.py`. */
export function resolveStatuspageServerScript(): string {
  return path.resolve(
    resolvePackageRoot(import.meta.url),
    "scripts",
    "statuspage",
    "statuspage_server.py",
  );
}

/** Match `statuspage_server.py` slug normalization for repo deep-links. */
export function slugifyRepoLabel(label: string): string {
  return label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "repo";
}

/** Build a user-reachable Status Page URL, optionally deep-linking to a repository slug. */
export function buildStatuspageRepoUrl(
  port: number,
  slug?: string | null,
  bindOrHost = "127.0.0.1",
  interfaces?: Parameters<typeof resolveReachableUrl>[0]["interfaces"],
): string {
  const urlPath = slug && slug.trim() ? `/?repo=${encodeURIComponent(slug.trim())}` : "";
  if (parseBindAddress(bindOrHost) !== null) {
    return resolveReachableUrl({ bind: bindOrHost, port, path: urlPath, interfaces }).url;
  }
  const base = `http://${formatHostForUrl(bindOrHost)}:${port}`;
  return `${base}${urlPath}`;
}

/** Read and validate `statuspage-server.lock`. Returns null when absent or malformed. */
export function readStatuspageLockfile(lockfilePath: string): StatuspageLockInfo | null {
  try {
    const st = fs.lstatSync(lockfilePath);
    if (!st.isFile() || st.size > 4096) return null;
    const raw = JSON.parse(fs.readFileSync(lockfilePath, "utf8"));
    if (!raw || typeof raw !== "object") return null;
    const pid = Number(raw.pid);
    const port = Number(raw.port);
    if (!Number.isInteger(pid) || pid <= 0) return null;
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
    const lockBind = typeof raw.bind === "string" && raw.bind ? raw.bind : undefined;
    return {
      pid,
      port,
      bind: lockBind,
      url: typeof raw.url === "string" && raw.url ? raw.url : resolveReachableUrl({ bind: lockBind, port }).url,
      hub: Boolean(raw.hub),
      startedAt: typeof raw.startedAt === "string" ? raw.startedAt : undefined,
    };
  } catch {
    return null;
  }
}

/** True when PID is alive on the local host. */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}

/** Probe `GET /api/health` on 127.0.0.1:<port> and verify it belongs to statuspage. */
export function probeStatuspageHealth(port: number, host = "127.0.0.1"): Promise<StatuspageHealth | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val: StatuspageHealth | null) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const req = http.request(
      { hostname: host, port, path: "/api/health", method: "GET", timeout: HEALTH_PROBE_TIMEOUT_MS },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          if (body.length < 16_384) body += chunk;
        });
        res.on("end", () => {
          try {
            const parsed = JSON.parse(body);
            if (
              res.statusCode === 200 &&
              parsed &&
              typeof parsed === "object" &&
              parsed.service === "statuspage" &&
              parsed.status === "ok"
            ) {
              const rawAr = parsed.auto_refresh && typeof parsed.auto_refresh === "object" ? parsed.auto_refresh : null;
              const autoRefresh: StatuspageAutoRefresh | undefined = rawAr
                ? {
                    enabled: Boolean(rawAr.enabled),
                    interval_minutes:
                      typeof rawAr.interval_minutes === "number" && Number.isFinite(rawAr.interval_minutes)
                        ? rawAr.interval_minutes
                        : 0,
                    running: Boolean(rawAr.running),
                    last_run_at: typeof rawAr.last_run_at === "string" ? rawAr.last_run_at : "",
                    next_run_at: typeof rawAr.next_run_at === "string" ? rawAr.next_run_at : "",
                    last_error: typeof rawAr.last_error === "string" ? rawAr.last_error : "",
                  }
                : undefined;
              finish({
                ok: true,
                status: parsed.status,
                port: Number.isInteger(parsed.port) ? parsed.port : port,
                bind: typeof parsed.bind === "string" && parsed.bind ? parsed.bind : undefined,
                pid: Number.isInteger(parsed.pid) ? parsed.pid : null,
                hub: Boolean(parsed.hub),
                repos: typeof parsed.repos === "number" ? parsed.repos : 0,
                ...(autoRefresh ? { auto_refresh: autoRefresh } : {}),
              });
              return;
            }
          } catch {
            /* invalid JSON */
          }
          finish(null);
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
 * Resolve the remote hub's Status Page target from `pi_ws_remote_url`.
 *
 * The hub's HTTP status page is served on `statuspage_port` on the same host as
 * the configured WebSocket hub URL. Returns null for malformed URLs or ports.
 */
export function resolveRemoteStatuspageTarget(
  remoteHubUrl: string,
  statuspagePort: number,
): StatuspageRemoteTarget | null {
  const raw = String(remoteHubUrl || "").trim();
  if (!raw || !Number.isInteger(statuspagePort) || statuspagePort <= 0 || statuspagePort > 65535) {
    return null;
  }
  try {
    const parsed = new URL(raw);
    if (!["ws:", "wss:", "http:", "https:"].includes(parsed.protocol)) return null;
    const host = parsed.hostname.replace(/^\[|\]$/g, "");
    if (!host) return null;
    return {
      host,
      port: statuspagePort,
      url: buildStatuspageRepoUrl(statuspagePort, null, host),
    };
  } catch {
    return null;
  }
}

/**
 * Find the Status Page slug of the repo that a hub's `/repos.json` lists for a session. The hub decides by repo
 * identity; a folder name or path on this machine says nothing about the repos of the hub machine.
 */
export function resolveRegisteredStatuspageSlug(
  repos: readonly StatuspageRemoteRepoEntry[] | null | undefined,
  sessionId: string | null | undefined,
): string | null {
  if (!Array.isArray(repos) || !sessionId) return null;
  const entry = repos.find((r) => Array.isArray(r?.remote_session_ids) && r.remote_session_ids.includes(sessionId));
  return typeof entry?.slug === "string" && entry.slug.trim() ? entry.slug.trim() : null;
}

/** Fetch a Status Page hub's registered repositories (`GET /repos.json`). */
export function fetchStatuspageRepos(
  port: number,
  host = "127.0.0.1",
  timeoutMs = HEALTH_PROBE_TIMEOUT_MS,
): Promise<StatuspageRemoteRepoEntry[] | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (repos: StatuspageRemoteRepoEntry[] | null) => {
      if (settled) return;
      settled = true;
      resolve(repos);
    };
    const req = http.request(
      {
        hostname: host,
        port,
        path: "/repos.json",
        method: "GET",
        timeout: timeoutMs,
        agent: false,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          if (body.length < 256 * 1024) body += chunk;
        });
        res.on("end", () => {
          if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
            finish(null);
            return;
          }
          try {
            const parsed = JSON.parse(body);
            const repos = Array.isArray(parsed?.repos) ? parsed.repos : null;
            finish(
              repos
                ? repos.filter((entry: unknown): entry is StatuspageRemoteRepoEntry =>
                    Boolean(entry && typeof entry === "object"),
                  )
                : null,
            );
          } catch {
            finish(null);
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

/** Register a git repository with a running Status Page hub via `POST /api/repos`. */
export function registerRepoWithStatuspage(
  port: number,
  repoPath: string,
  label: string,
  host = "127.0.0.1",
): Promise<{ ok: boolean; slug?: string; url?: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val: { ok: boolean; slug?: string; url?: string }) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const payload = JSON.stringify({ repo_path: repoPath, label });
    const req = http.request(
      {
        hostname: host,
        port,
        path: "/api/repos",
        method: "POST",
        timeout: REGISTER_TIMEOUT_MS,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
        },
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          if (body.length < 16_384) body += chunk;
        });
        res.on("end", () => {
          try {
            const parsed = JSON.parse(body);
            if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300 && parsed?.ok) {
              const slug = typeof parsed?.repo?.slug === "string" ? parsed.repo.slug : slugifyRepoLabel(label);
              const url = typeof parsed?.url === "string" ? parsed.url : buildStatuspageRepoUrl(port, slug, host);
              finish({ ok: true, slug, url });
              return;
            }
          } catch {
            /* ignore */
          }
          finish({ ok: false });
        });
      },
    );
    req.on("error", () => finish({ ok: false }));
    req.on("timeout", () => {
      req.destroy();
      finish({ ok: false });
    });
    req.write(payload);
    req.end();
  });
}

function collectTempRoots(extraRoots?: readonly string[]): string[] {
  const source = extraRoots ?? [os.tmpdir(), "/tmp"];
  const roots = new Set<string>();
  for (const candidate of source) {
    if (!candidate) continue;
    const resolved = path.resolve(candidate);
    roots.add(resolved);
    try {
      roots.add(fs.realpathSync(resolved));
    } catch {
      /* ignore unavailable realpath */
    }
  }
  return [...roots];
}

function isPathWithinRoot(targetPath: string, rootPath: string): boolean {
  const rel = path.relative(rootPath, targetPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** True when `dirPath` (or its resolved realpath) equals or sits inside `os.tmpdir()` / `/tmp` (or `tempRoots`). */
export function isInsideTempDir(dirPath: string, tempRoots?: readonly string[]): boolean {
  if (!dirPath || !dirPath.trim()) return false;
  const candidates = new Set<string>([path.resolve(dirPath)]);
  try {
    candidates.add(fs.realpathSync(dirPath));
  } catch {
    /* path may not exist on disk */
  }
  const normalizedRoots = collectTempRoots(tempRoots);
  for (const candidate of candidates) {
    for (const root of normalizedRoots) {
      if (isPathWithinRoot(candidate, root)) return true;
    }
  }
  return false;
}

/**
 * Verify `cwd` is an existing directory recognized by Git (`git rev-parse --git-common-dir`)
 * and resolve it to the main checkout root via the canonical `tryResolveMainCheckoutRoot` helper
 * (falling back to the live `--git-common-dir` parent if the shared cache holds a stale negative entry).
 */
export function findGitRepoRoot(cwd: string): string | null {
  if (!cwd || !cwd.trim()) return null;
  const resolved = path.resolve(cwd);
  try {
    if (!fs.statSync(resolved).isDirectory()) return null;
    const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd: resolved,
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!common || common.startsWith("fatal")) return null;
    return tryResolveMainCheckoutRoot(resolved) ?? path.dirname(path.resolve(resolved, common));
  } catch {
    return null;
  }
}

/** Register the built-in Status Page extension (`/statuspage`, `daemon_manage`, TUI link, PiDash event). */
export function registerStatuspage(pi: ExtensionAPI, opts: StatuspageRegisterOptions = {}): void {
  if (process.env.PI_SUBAGENT_CHILD === "1") return;
  if (shouldSkipOneshotRegister(log)) return;

  const supervisedPeer = isHeadlessChildSession();
  const projectCwd = process.cwd();
  const getSpCwd = (ctx?: any): string => (typeof ctx?.cwd === "string" && ctx.cwd ? ctx.cwd : projectCwd);
  const resolveConfiguredPort = (ctx?: any): number =>
    Number(getSetting(getSpCwd(ctx), "statuspage_port")) || DEFAULT_STATUSPAGE_PORT;
  const resolveConfiguredBind = (ctx?: any): string => resolveHubBind(getSpCwd(ctx));
  const resolveProbeHost = (ctx?: any): string => resolveLocalProbeHost(resolveConfiguredBind(ctx));
  const lockfilePath = opts.lockfilePath ?? resolveStatuspageLockfilePath(opts.homeDir);
  const probeHealth = (p: number, hostOverride?: string) =>
    opts.probeHealthFn
      ? opts.probeHealthFn(p, hostOverride)
      : probeStatuspageHealth(p, hostOverride ?? resolveProbeHost(lastCtx));
  const control = opts.controlFn ?? ((action: WebServerAction, { remember }: { remember: boolean }) => askHubForServer("statuspage", action, { remember }));
  const registerRepo = (port: number, repoRoot: string, label: string, hostOverride?: string) =>
    opts.registerRepoFn
      ? opts.registerRepoFn(port, repoRoot, label, hostOverride)
      : registerRepoWithStatuspage(port, repoRoot, label, hostOverride ?? resolveProbeHost(lastCtx));
  const resolveRoot = opts.resolveRepoRootFn ?? findGitRepoRoot;
  const fetchRemoteRepos = (port: number, host?: string) =>
    opts.fetchStatuspageReposFn
      ? opts.fetchStatuspageReposFn(port, host)
      : fetchStatuspageRepos(port, host ?? "127.0.0.1");
  const fetchRemoteStatuspagePort = (host: string, hubPort: number, secure: boolean) =>
    opts.fetchRemoteStatuspagePortFn
      ? opts.fetchRemoteStatuspagePortFn(host, hubPort, secure)
      : fetchHubPort("statuspagePort", { host, port: hubPort, secure });
  const resolveRemoteTarget = async (cwd: string): Promise<StatuspageRemoteTarget | null> => {
    if (!isRemoteHubMode(cwd)) return null;
    const remote = getRemoteHubConfig(cwd);
    if (!remote?.url) return null;
    const hubTarget = resolveRemoteHubHttpTarget(remote.url);
    if (!hubTarget) return null;
    const address = await resolveHubAddress(hubTarget.host);
    const fallbackPort = resolveConfiguredPort(lastCtx);
    let discoveredPort: number | null = null;
    try {
      discoveredPort = await fetchRemoteStatuspagePort(hubTarget.secure ? hubTarget.host : address, hubTarget.port, hubTarget.secure);
    } catch (err: any) {
      log.debug("statuspage_remote_port_discovery_failed", {
        host: hubTarget.host,
        port: hubTarget.port,
        error: err?.message ?? String(err),
      });
    }
    const statuspagePort =
      typeof discoveredPort === "number" &&
      Number.isInteger(discoveredPort) &&
      discoveredPort > 0 &&
      discoveredPort <= 65535
        ? discoveredPort
        : fallbackPort;
    return resolveRemoteStatuspageTarget(`ws://${formatHostForUrl(address)}`, statuspagePort);
  };
  const watchDir =
    opts.watchDirFn ??
    ((
      dir: string,
      options: { persistent: boolean },
      listener: (eventType: string, filename: string | Buffer | null) => void,
    ) => fs.watch(dir, options, listener));
  const watchDebounceMs = Math.max(0, opts.watchDebounceMs ?? DEFAULT_WATCH_DEBOUNCE_MS);
  const livenessPollMs =
    opts.livenessPollMs !== undefined ? Math.max(0, opts.livenessPollMs) : DEFAULT_LIVENESS_POLL_MS;
  const waitReady =
    opts.waitReadyFn ??
    ((port: number, maxWaitSeconds: number) =>
      waitForDaemon(port, maxWaitSeconds, (msg) => log.debug(msg), async (p) => Boolean(await probeHealth(p))));

  let shutDown = false;
  let sessionGen = 0;
  let stateEpoch = 0;
  let activePort: number | null = null;
  let activeBind: string | null = null;
  let activeSlug: string | null = null;
  let activeCwd: string | null = null;
  let activePid: number | null = null;
  let activeRegFailed = false;
  let lastCtx: any = null;
  let lockWatcher: fs.FSWatcher | null = null;
  let watchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let livenessTimer: ReturnType<typeof setInterval> | null = null;
  let externalSyncInFlight = false;
  let externalSyncPending = false;

  function isTrustedLocalBind(bind: string | undefined | null, configuredBind: string): boolean {
    const parsed = parseBindAddress(bind);
    if (!parsed) return false;
    if (isLoopbackBindAddress(parsed) || isWildcardBindAddress(parsed)) return true;
    const normalized = normalizeIpAddress(parsed);
    if (normalized === normalizeIpAddress(configuredBind)) return true;
    const ifaces = os.networkInterfaces();
    for (const entries of Object.values(ifaces)) {
      for (const entry of entries ?? []) {
        if (normalizeIpAddress(entry.address) === normalized) return true;
      }
    }
    return false;
  }

  function resolveDetectedBind(
    running: { health: StatuspageHealth; lock: StatuspageLockInfo | null },
    ctx: any,
  ): string {
    const configuredBind = resolveConfiguredBind(ctx);
    const healthBind = parseBindAddress(running.health.bind);
    if (healthBind && isTrustedLocalBind(healthBind, configuredBind)) return healthBind;
    const lockBind = parseBindAddress(running.lock?.bind);
    if (lockBind && isTrustedLocalBind(lockBind, configuredBind)) return lockBind;
    return configuredBind;
  }

  function emitInfo(): void {
    try {
      const effectiveBind = activeBind ?? resolveConfiguredBind(lastCtx);
      const payload: StatuspageInfoEvent | null = activePort
        ? { port: activePort, url: buildStatuspageRepoUrl(activePort, activeSlug, effectiveBind), slug: activeSlug }
        : null;
      pi.events?.emit?.("statuspage:info", payload);
    } catch (err: any) {
      log.debug("statuspage_info_emit_failed", { error: err?.message ?? String(err) });
    }
  }

  function updateTuiSlot(ctx: any): void {
    if (!ctx?.hasUI || !isLiveExtensionCtx(ctx)) return;
    if (activePort) {
      const portSnapshot = activePort;
      const bindSnapshot = activeBind ?? resolveConfiguredBind(ctx);
      const slugSnapshot = activeSlug;
      const remoteHub = isRemoteHubMode(getSpCwd(ctx));
      const url = buildStatuspageRepoUrl(portSnapshot, slugSnapshot, bindSnapshot);
      const label = hyperlink("status", url);
      setSlot("statuspage", ctx.ui.theme.fg("accent", label), ctx);
      setSlotTooltip("statuspage", (theme, termRows, termCols) => {
        const urlPath = slugSnapshot ? `/?repo=${encodeURIComponent(slugSnapshot)}` : "";
        if (remoteHub) {
          if (!theme) {
            return {
              title: "status",
              lines: [url, `Remote hub status page (${bindSnapshot}:${portSnapshot})`],
              maxWidth: Math.max(24, Math.min(78, url.length + 4)),
              maxLines: 2,
            };
          }
          const fg = (color: Parameters<typeof theme.fg>[0], text: string): string => {
            try {
              return theme.fg(color, text);
            } catch {
              return text;
            }
          };
          return {
            title: "status",
            lines: [
              fg("accent", url),
              fg("dim", `Remote hub status page (${bindSnapshot}:${portSnapshot})`),
            ],
            maxWidth: Math.max(24, Math.min(78, url.length + 4)),
            maxLines: 2,
          };
        }
        return buildDaemonQrTooltip({
          service: "status",
          port: portSnapshot,
          bind: bindSnapshot,
          path: urlPath,
          termRows,
          termCols,
          theme,
        });
      });
    } else {
      clearSlot("statuspage", ctx);
      clearSlotTooltip("statuspage");
    }
  }

  async function detectRunning(): Promise<{
    health: StatuspageHealth;
    lock: StatuspageLockInfo | null;
    probeHost: string;
  } | null> {
    const configuredPort = resolveConfiguredPort(lastCtx);
    const configuredBind = resolveConfiguredBind(lastCtx);
    const configuredHost = resolveLocalProbeHost(configuredBind);
    const lock = readStatuspageLockfile(lockfilePath);
    const trustedLockBind =
      lock?.bind && isTrustedLocalBind(lock.bind, configuredBind) ? lock.bind : undefined;
    const lockHost = trustedLockBind ? resolveLocalProbeHost(trustedLockBind) : configuredHost;
    if (lock) {
      // Probe the lockfile's recorded bind first when it is a trusted local address so
      // rebinding (e.g. 127.0.0.1 -> LAN IP) still finds the old server without probing remote IPs.
      const health = await probeHealth(lock.port, lockHost);
      if (health?.ok) return { health, lock, probeHost: lockHost };
    }
    if (!lock || lock.port !== configuredPort || lockHost !== configuredHost) {
      const health = await probeHealth(configuredPort, configuredHost);
      if (health?.ok) {
        return { health, lock: lock && lock.port === configuredPort ? lock : null, probeHost: configuredHost };
      }
    }
    if (activePort) {
      const prevHost = activeBind ? resolveLocalProbeHost(activeBind) : configuredHost;
      if (activePort !== configuredPort || prevHost !== configuredHost) {
        const health = await probeHealth(activePort, prevHost);
        if (health?.ok) return { health, lock: null, probeHost: prevHost };
      }
    }
    return null;
  }

  function resolveEligibleRepoRoot(cwd: string): string | null {
    // First: every other check touches the path, and a dead mount hangs.
    if (findNetworkMount(cwd)) {
      log.info("statuspage_skip_auto_register_network_mount", { cwd });
      return null;
    }
    if (isInsideTempDir(cwd, opts.tempRoots)) {
      log.debug("statuspage_skip_auto_register_temp_dir", { cwd });
      return null;
    }
    const root = resolveRoot(cwd);
    if (!root) {
      log.debug("statuspage_skip_auto_register_non_git", { cwd });
      return null;
    }
    if (findNetworkMount(root)) {
      log.info("statuspage_skip_auto_register_network_mount", { cwd, root });
      return null;
    }
    if (isInsideTempDir(root, opts.tempRoots)) {
      log.debug("statuspage_skip_auto_register_temp_dir", { cwd, root });
      return null;
    }
    return root;
  }

  async function ensureRegistered(
    port: number,
    cwd: string,
    probeHost?: string,
  ): Promise<{ attempted: boolean; ok: boolean; slug: string | null }> {
    const root = resolveEligibleRepoRoot(cwd);
    if (!root) return { attempted: false, ok: true, slug: null };
    const label = path.basename(root);
    const res = await registerRepo(port, root, label, probeHost ?? resolveProbeHost(lastCtx));
    if (res.ok && res.slug) {
      return { attempted: true, ok: true, slug: res.slug };
    }
    log.warn("statuspage_repo_register_failed", { port, root, label });
    return { attempted: true, ok: false, slug: null };
  }

  function clearActiveState(ctx: any): void {
    stateEpoch++;
    activePort = null;
    activeBind = null;
    activeSlug = null;
    activeCwd = null;
    activePid = null;
    activeRegFailed = false;
    updateTuiSlot(ctx);
    emitInfo();
  }

  async function startDaemon(ctx: any, action: "start" | "restart", notifyProgress: boolean, remember = true): Promise<DaemonActionResult> {
    const cwd = ctx?.cwd || process.cwd();
    stateEpoch++;
    const isStale = () => shutDown;
    const port = resolveConfiguredPort(ctx);
    const bind = resolveConfiguredBind(ctx);
    if (notifyProgress && ctx?.hasUI && isLiveExtensionCtx(ctx)) ctx.ui.notify(`Starting statuspage on ${formatHostForUrl(bind)}:${port}…`, "info");
    const problem = await control(action, { remember });
    if (problem) return { ok: false, running: false, port: null, text: `statuspage ${action} failed: ${problem}` };
    const ready = await waitReady(port, STARTUP_WAIT_SECONDS);
    if (isStale()) return { ok: false, running: false, port: null, text: "statuspage start superseded." };
    if (!ready) {
      clearActiveState(ctx);
      return { ok: false, running: false, port: null, text: `statuspage failed to start on port ${port} — check ~/.pi/statuspage-server.log` };
    }
    const reg = await ensureRegistered(port, cwd, resolveLocalProbeHost(bind));
    if (isStale()) return { ok: false, running: false, port: null, text: "statuspage start superseded." };
    stateEpoch++;
    activePort = port;
    activeBind = bind;
    activeSlug = reg.ok ? reg.slug : null;
    activeCwd = cwd;
    activePid = readStatuspageLockfile(lockfilePath)?.pid ?? null;
    activeRegFailed = reg.attempted && !reg.ok;
    updateTuiSlot(ctx);
    emitInfo();
    const regNote = activeRegFailed ? " (repo registration failed; showing hub root)" : "";
    return { ok: true, running: true, port, text: `statuspage running at ${buildStatuspageRepoUrl(port, activeSlug, bind)}${regNote}` };
  }

  async function stopDaemon(ctx: any): Promise<DaemonActionResult> {
    stateEpoch++;
    const problem = await control("stop", { remember: true });
    if (problem) return { ok: false, text: `statuspage stop failed: ${problem}` };
    clearActiveState(ctx);
    return { ok: true, running: false, port: null, text: "statuspage stopped. It stays off until /statuspage start." };
  }

  async function statusDaemon(ctx: any): Promise<DaemonActionResult> {
    const cwd = ctx?.cwd || process.cwd();
    const running = await detectRunning();
    if (!running) {
      clearActiveState(ctx);
      return { ok: true, running: false, port: null, text: "statuspage: stopped (run /statuspage start to launch)" };
    }
    stateEpoch++;
    activePort = running.health.port;
    activeBind = resolveDetectedBind(running, ctx);
    activeCwd = cwd;
    activePid = running.health.pid ?? running.lock?.pid ?? null;
    if (!activeSlug) {
      const root = resolveEligibleRepoRoot(cwd);
      activeSlug = root ? slugifyRepoLabel(path.basename(root)) : null;
    }
    updateTuiSlot(ctx);
    emitInfo();
    const url = buildStatuspageRepoUrl(activePort, activeSlug, activeBind);
    return {
      ok: true,
      running: true,
      port: activePort,
      text: `statuspage: running at ${url} (${running.health.repos} repo${running.health.repos === 1 ? "" : "s"})`,
    };
  }

  async function executeAction(
    action: DaemonAction,
    ctx: any,
    actionOpts?: { notifyProgress?: boolean; fromSettings?: boolean },
  ): Promise<DaemonActionResult> {
    if (supervisedPeer && action !== "status") {
      return {
        ok: false,
        text: `Refused: statuspage "${action}" is blocked inside supervised COMS peers. Only read-only "status" is permitted.`,
      };
    }
    const actionCwd = ctx?.cwd || process.cwd();
    if (isRemoteHubMode(actionCwd)) {
      const problem = action === "status" ? null : await control(action, { remember: !actionOpts?.fromSettings });
      return { ok: !problem, running: false, port: null, disabled: true, remote: true, text: remoteActionText("statuspage", action, problem) };
    }
    const notifyProgress = actionOpts?.notifyProgress ?? false;
    if (action === "status") return statusDaemon(ctx);
    if (action === "stop") return stopDaemon(ctx);
    return startDaemon(ctx, action, notifyProgress, !actionOpts?.fromSettings);
  }

  registerDaemonCommand(
    pi,
    "statuspage",
    async (args, ctx) => {
      const sub = (args || "").trim().toLowerCase();
      const action: DaemonAction =
        sub === "stop" || sub === "restart" || sub === "status" || sub === "start" ? sub : "start";
      const res = await executeAction(action, ctx, { notifyProgress: true });
      if (ctx?.hasUI && isLiveExtensionCtx(ctx)) {
        ctx.ui.notify(res.text, res.ok ? "info" : "error");
      }
    },
    executeAction,
  );

  // Supervised COMS peers expose ONLY the read-only `status` executor for `daemon_manage` —
  // never auto-spawn, register repos, or probe statuspage on session startup.
  if (supervisedPeer) {
    log.debug("statuspage_supervised_peer_readonly_only");
    return;
  }

  // Allow pidash to query current statuspage info whenever it connects after us.
  pi.events?.on?.("statuspage:request-info", () => {
    emitInfo();
  });

  function closeLockWatcher(): void {
    if (lockWatcher) {
      try {
        lockWatcher.close();
      } catch {
        /* ignore */
      }
      lockWatcher = null;
    }
  }

  function stopExternalSync(): void {
    closeLockWatcher();
    if (watchDebounceTimer) {
      clearTimeout(watchDebounceTimer);
      watchDebounceTimer = null;
    }
    if (livenessTimer) {
      clearInterval(livenessTimer);
      livenessTimer = null;
    }
    externalSyncInFlight = false;
    externalSyncPending = false;
  }

  async function syncRemoteHubStatus(
    ctx: any,
    expectedGen: number,
    epoch: number,
    target: StatuspageRemoteTarget,
  ): Promise<void> {
    const cwd = getSpCwd(ctx);
    const health = await probeHealth(target.port, target.host);
    if (shutDown || expectedGen !== sessionGen || epoch !== stateEpoch) return;
    if (!isLiveExtensionCtx(ctx) || !hasInteractiveTui(ctx)) return;

    if (!health?.ok) {
      if (activePort !== null) {
        log.info("statuspage_remote_sync_cleared", {
          host: target.host,
          port: target.port,
          prevPort: activePort,
          prevBind: activeBind,
        });
        clearActiveState(ctx);
      }
      return;
    }

    const repos = await fetchRemoteRepos(target.port, target.host);
    if (shutDown || expectedGen !== sessionGen || epoch !== stateEpoch) return;
    const nextSlug = resolveRegisteredStatuspageSlug(repos, ctx?.sessionManager?.getSessionId?.());
    if (!isLiveExtensionCtx(ctx) || !hasInteractiveTui(ctx)) return;

    const nextPid = health.pid ?? null;
    const stateChanged =
      activePort !== target.port ||
      activeBind !== target.host ||
      activeSlug !== nextSlug ||
      activeCwd !== cwd ||
      activePid !== nextPid ||
      activeRegFailed;
    activePort = target.port;
    activeBind = target.host;
    activeSlug = nextSlug;
    activeCwd = cwd;
    activePid = nextPid;
    activeRegFailed = false;
    if (stateChanged) {
      log.info("statuspage_remote_sync_updated", {
        host: target.host,
        port: target.port,
        slug: activeSlug,
      });
      updateTuiSlot(ctx);
      emitInfo();
    }
  }

  async function syncExternalStatus(expectedGen: number): Promise<void> {
    if (shutDown || expectedGen !== sessionGen) return;
    const ctx = lastCtx;
    if (!ctx || !isLiveExtensionCtx(ctx) || !hasInteractiveTui(ctx)) {
      stopExternalSync();
      return;
    }
    if (externalSyncInFlight) {
      externalSyncPending = true;
      return;
    }
    externalSyncInFlight = true;
    const epoch = stateEpoch;
    try {
      const cwd = getSpCwd(ctx);
      if (isRemoteHubMode(cwd)) {
        const target = await resolveRemoteTarget(cwd);
        if (!target) {
          if (activePort !== null) clearActiveState(ctx);
          return;
        }
        await syncRemoteHubStatus(ctx, expectedGen, epoch, target);
        return;
      }
      const running = await detectRunning();
      if (shutDown || expectedGen !== sessionGen || epoch !== stateEpoch) return;
      if (!isLiveExtensionCtx(ctx) || !hasInteractiveTui(ctx)) return;

      if (running) {
        const nextPort = running.health.port;
        const nextBind = resolveDetectedBind(running, ctx);
        const nextPid = running.health.pid ?? running.lock?.pid ?? null;
        const needsSync =
          activePort === null ||
          activePort !== nextPort ||
          activeBind !== nextBind ||
          activeCwd !== cwd ||
          activePid !== nextPid ||
          activeRegFailed;
        if (!needsSync) return;

        const reg = await ensureRegistered(nextPort, cwd, running.probeHost);
        if (shutDown || expectedGen !== sessionGen || epoch !== stateEpoch) return;
        if (!isLiveExtensionCtx(ctx) || !hasInteractiveTui(ctx)) return;

        const nextSlug = reg.ok ? reg.slug : null;
        const nextRegFailed = reg.attempted && !reg.ok;
        const stateChanged =
          activePort !== nextPort ||
          activeBind !== nextBind ||
          activeSlug !== nextSlug ||
          activeCwd !== cwd;
        activePort = nextPort;
        activeBind = nextBind;
        activeSlug = nextSlug;
        activeCwd = cwd;
        activePid = nextPid;
        activeRegFailed = nextRegFailed;
        if (stateChanged) {
          log.info("statuspage_external_sync_updated", {
            port: activePort,
            bind: activeBind,
            slug: activeSlug,
          });
          updateTuiSlot(ctx);
          emitInfo();
        }
      } else if (activePort !== null) {
        log.info("statuspage_external_sync_cleared", { prevPort: activePort, prevBind: activeBind });
        clearActiveState(ctx);
      }
    } catch (err: any) {
      log.warn("statuspage_external_sync_error", { error: err?.message ?? String(err) });
    } finally {
      if (expectedGen === sessionGen) {
        externalSyncInFlight = false;
        if (externalSyncPending && !shutDown) {
          externalSyncPending = false;
          void syncExternalStatus(expectedGen);
        }
      }
    }
  }

  function scheduleExternalSync(expectedGen: number): void {
    if (shutDown || expectedGen !== sessionGen) return;
    if (watchDebounceMs === 0) {
      void syncExternalStatus(expectedGen);
      return;
    }
    if (watchDebounceTimer) {
      clearTimeout(watchDebounceTimer);
    }
    watchDebounceTimer = setTimeout(() => {
      watchDebounceTimer = null;
      void syncExternalStatus(expectedGen);
    }, watchDebounceMs);
    watchDebounceTimer.unref?.();
  }

  function attachLockWatcher(expectedGen: number): void {
    if (shutDown || expectedGen !== sessionGen || lockWatcher) return;
    const lockDir = path.dirname(lockfilePath);
    const lockBase = path.basename(lockfilePath);
    try {
      const watcher = watchDir(lockDir, { persistent: false }, (_eventType, filename) => {
        if (shutDown || expectedGen !== sessionGen) return;
        if (filename != null) {
          const name = String(filename);
          if (name !== "" && name !== lockBase) return;
        }
        scheduleExternalSync(expectedGen);
      });
      watcher.unref?.();
      watcher.on("error", (err: NodeJS.ErrnoException) => {
        log.debug("statuspage_lockfile_watch_error", {
          dir: lockDir,
          code: err?.code,
          error: err?.message ?? String(err),
        });
        if (lockWatcher === watcher) {
          closeLockWatcher();
        }
      });
      lockWatcher = watcher;
      log.debug("statuspage_lockfile_watch_started", { dir: lockDir, file: lockBase, debounceMs: watchDebounceMs });
    } catch (err: any) {
      log.debug("statuspage_lockfile_watch_unavailable", {
        dir: lockDir,
        code: err?.code,
        error: err?.message ?? String(err),
      });
    }
  }

  function startExternalSync(ctx: any, expectedGen: number): void {
    stopExternalSync();
    if (shutDown || expectedGen !== sessionGen) return;
    if (!hasInteractiveTui(ctx)) return;
    const remoteHub = isRemoteHubMode(getSpCwd(ctx));
    if (!remoteHub) {
      attachLockWatcher(expectedGen);
    }
    if (livenessPollMs > 0) {
      livenessTimer = setInterval(() => {
        if (shutDown || expectedGen !== sessionGen) {
          stopExternalSync();
          return;
        }
        if (!remoteHub && !lockWatcher && fs.existsSync(path.dirname(lockfilePath))) {
          attachLockWatcher(expectedGen);
        }
        void syncExternalStatus(expectedGen);
      }, livenessPollMs);
      livenessTimer.unref?.();
    }
  }

  const unsubSettingsWatch = subscribeDaemonSettingsChanged(
    pi,
    new Set(["pi_ws_bind", "statuspage_port"]),
    async ({ keys, cwd }) => {
      const ctx = lastCtx;
      if (isHeadlessChildSession() || (ctx != null && !hasInteractiveTui(ctx))) return;
      clearSettingsCache();
      const effectiveCtx = ctx ?? { cwd, hasUI: false, mode: "tui" };
      // The hub restarts all its servers when its own address changes; only the link follows.
      if (isRemoteHubMode(effectiveCtx.cwd || cwd) || !keys.has("statuspage_port")) {
        if (ctx && hasInteractiveTui(ctx)) {
          if (!livenessTimer) startExternalSync(ctx, sessionGen);
          void syncExternalStatus(sessionGen);
        }
        return;
      }
      const res = await executeAction("restart", effectiveCtx, { fromSettings: true });
      if (ctx?.hasUI && isLiveExtensionCtx(ctx)) ctx.ui.notify(res.text, res.ok ? "info" : "warning");
    },
    {
      debounceMs: opts.settingsDebounceMs,
      isDisposed: () => shutDown,
      getCtx: () => lastCtx,
    },
  );

  function syncSession(ctx: any): void {
    if (shutDown) return;
    stopExternalSync();
    const gen = ++sessionGen;
    stateEpoch++;
    lastCtx = ctx;
    const cwd = getSpCwd(ctx);
    if (isRemoteHubMode(cwd)) {
      log.info("statuspage_sync_remote_hub_mode", { cwd });
      if (hasInteractiveTui(ctx)) {
        startExternalSync(ctx, gen);
        void syncExternalStatus(gen);
      } else {
        clearActiveState(ctx);
      }
      return;
    }
    const isInteractiveTui = hasInteractiveTui(ctx);
    if (isInteractiveTui) {
      startExternalSync(ctx, gen);
      externalSyncInFlight = true;
    }
    void (async () => {
      try {
        const running = await detectRunning();
        if (shutDown || gen !== sessionGen) return;
        if (running) {
          const detectedBind = resolveDetectedBind(running, ctx);
          const reg = await ensureRegistered(running.health.port, cwd, running.probeHost);
          if (shutDown || gen !== sessionGen) return;
          stateEpoch++;
          activePort = running.health.port;
          activeBind = detectedBind;
          activeSlug = reg.ok ? reg.slug : null;
          activeCwd = cwd;
          activePid = running.health.pid ?? running.lock?.pid ?? null;
          activeRegFailed = reg.attempted && !reg.ok;
          updateTuiSlot(ctx);
          emitInfo();
          return;
        }
        clearActiveState(ctx);
      } catch (err: any) {
        log.warn("statuspage_session_sync_error", { error: err?.message ?? String(err) });
      } finally {
        if (gen === sessionGen && isInteractiveTui) {
          externalSyncInFlight = false;
          if (externalSyncPending && !shutDown) {
            externalSyncPending = false;
            void syncExternalStatus(gen);
          }
        }
      }
    })();
  }

  pi.on("session_start", (_event, ctx) => syncSession(ctx));

  pi.on("session_shutdown", () => {
    shutDown = true;
    sessionGen++;
    stateEpoch++;
    stopExternalSync();
    unsubSettingsWatch();
    clearSlotTooltip("statuspage");
    if (lastCtx) {
      clearSlot("statuspage", lastCtx);
      lastCtx = null;
    }
  });
}
