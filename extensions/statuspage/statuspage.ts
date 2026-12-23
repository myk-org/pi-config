/**
 * Built-in loopback PR & work Status Page daemon adapter.
 *
 * Thin lifecycle wrapper over `scripts/statuspage/statuspage_server.py` (loopback HTTP+SSE hub):
 * - Lockfile discovery & health probing (`~/.pi/statuspage-server.lock` + `GET /api/health`)
 * - `/statuspage [start|stop|restart|status]` command & `daemon_manage(name="statuspage")` integration
 * - Clickable OSC 8 TUI status bar link (`9b-statuspage` slot via `status-bar.ts`)
 * - Event publication (`statuspage:info`) so PiDash can render a direct repo deep-link
 */

import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { hyperlink } from "@earendil-works/pi-tui";
import { resolvePackageRoot } from "../shared/package-root.js";
import {
  registerDaemonCommand,
  subscribeDaemonSettingsChanged,
  waitForDaemon,
  type DaemonAction,
  type DaemonActionResult,
} from "../shared/daemon-manager.js";
import { hasInteractiveTui, isHeadlessChildSession, isLiveExtensionCtx } from "../shared/live-ctx.js";
import {
  DEFAULT_BIND_ADDRESS,
  formatHostForUrl,
  isLoopbackBindAddress,
  isWildcardBindAddress,
  normalizeIpAddress,
  parseBindAddress,
  resolveLocalProbeHost,
  resolveReachableUrl,
} from "../shared/lan-host.js";
import { createLogger } from "../shared/logger.js";
import { shouldSkipOneshotRegister } from "../shared/oneshot.js";
import {
  clearSettingsCache,
  getGlobalSettingsPath,
  getRemoteHubConfig,
  getSetting,
  isRemoteHubMode,
  readSettingsFile,
  resolveSetting,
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
const STARTUP_WAIT_SECONDS = 15;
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
  /** `/repos.json` emits `path`; older/custom payloads may use `repo_path`. */
  path?: string;
  repo_path?: string;
}

export interface StatuspageRemoteTarget {
  host: string;
  port: number;
  url: string;
}

export interface RemoteHubHttpTarget {
  host: string;
  port: number;
  secure: boolean;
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
  spawnServerFn?: (
    port: number,
    repoRoot: string | null,
    lockfilePath: string,
    bind?: string,
    refreshIntervalMinutes?: number | null,
    remoteReadOnly?: boolean,
  ) => void;
  stopPidFn?: (pid: number) => boolean;
  registerRepoFn?: (
    port: number,
    repoRoot: string,
    label: string,
    host?: string,
  ) => Promise<{ ok: boolean; slug?: string; url?: string }>;
  waitReadyFn?: (port: number, maxWaitSeconds: number) => Promise<boolean>;
  resolveRepoRootFn?: (cwd: string) => string | null;
  tempRoots?: readonly string[];
  sleepFn?: (ms: number) => Promise<void>;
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

/** Resolve the hub's HTTP endpoint (host/port/protocol) from `pi_ws_remote_url`. */
export function resolveRemoteHubHttpTarget(remoteHubUrl: string): RemoteHubHttpTarget | null {
  const raw = String(remoteHubUrl || "").trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (!["ws:", "wss:", "http:", "https:"].includes(parsed.protocol)) return null;
    const host = parsed.hostname.replace(/^\[|\]$/g, "");
    if (!host) return null;
    const secure = parsed.protocol === "wss:" || parsed.protocol === "https:";
    const port = parsed.port ? Number(parsed.port) : secure ? 443 : 80;
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
    return { host, port, secure };
  } catch {
    return null;
  }
}

/**
 * Discover the hub's Status Page port from `pi-ws-server` `GET /api/health`.
 *
 * The hub's Status Page daemon has its own `statuspage_port`; the remote
 * client's local setting must not be assumed to match it.
 */
export function fetchHubStatuspagePort(
  host: string,
  hubPort: number,
  secure = false,
  timeoutMs = HEALTH_PROBE_TIMEOUT_MS,
): Promise<number | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (port: number | null) => {
      if (settled) return;
      settled = true;
      resolve(port);
    };
    const transport = secure ? https : http;
    const req = transport.request(
      {
        hostname: host,
        port: hubPort,
        path: "/api/health",
        method: "GET",
        timeout: timeoutMs,
        agent: false,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          if (body.length < 16_384) body += chunk;
        });
        res.on("end", () => {
          if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
            finish(null);
            return;
          }
          try {
            const parsed = JSON.parse(body);
            const port = Number(parsed?.statuspagePort);
            finish(Number.isInteger(port) && port > 0 && port <= 65535 ? port : null);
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

/**
 * Find the Status Page slug for a local git repo root in a hub's `/repos.json`
 * payload. Prefers an exact path match, then the slugified basename
 * (matching `statuspage_server.py` slug normalization).
 */
export function resolveRegisteredStatuspageSlug(
  repos: readonly StatuspageRemoteRepoEntry[] | null | undefined,
  repoRoot: string,
): string | null {
  if (!Array.isArray(repos) || !repoRoot) return null;
  const normalizedRoot = path.resolve(repoRoot);
  const basenameSlug = slugifyRepoLabel(path.basename(normalizedRoot));
  let basenameMatch: string | null = null;
  for (const entry of repos) {
    if (!entry || typeof entry !== "object") continue;
    const slug = typeof entry.slug === "string" ? entry.slug.trim() : "";
    if (!slug) continue;
    const rawEntryPath =
      typeof entry.path === "string"
        ? entry.path
        : typeof entry.repo_path === "string"
          ? entry.repo_path
          : "";
    const entryPath = rawEntryPath.trim();
    if (entryPath) {
      try {
        if (path.resolve(entryPath) === normalizedRoot) return slug;
      } catch {
        /* ignore malformed path */
      }
    }
    if (slug === basenameSlug && !basenameMatch) basenameMatch = slug;
  }
  return basenameMatch;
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

/** Default OS temp roots: `osTmpDir` plus POSIX `/tmp` on non-Windows platforms. */
export function defaultTempRoots(
  platform: NodeJS.Platform = process.platform,
  osTmpDir: string = os.tmpdir(),
): string[] {
  return platform === "win32" ? [osTmpDir] : [osTmpDir, "/tmp"];
}

function collectTempRoots(extraRoots?: readonly string[], platform: NodeJS.Platform = process.platform): string[] {
  const source = extraRoots ?? defaultTempRoots(platform);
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

function defaultSpawnServer(
  port: number,
  repoRoot: string | null,
  lockfilePath: string,
  bind = DEFAULT_BIND_ADDRESS,
  refreshIntervalMinutes?: number | null,
  remoteReadOnly = false,
): void {
  const serverScript = resolveStatuspageServerScript();
  const logFile = path.join(path.dirname(lockfilePath), "statuspage-server.log");
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const args = [serverScript, "--hub", "--port", String(port), "--bind", bind, "--lockfile", lockfilePath];
  if (remoteReadOnly) {
    args.push("--remote-read-only");
  }
  if (repoRoot) {
    args.push("--repo-dir", repoRoot);
  }
  const childEnv: NodeJS.ProcessEnv = { ...process.env, PI_STATUSPAGE_BIND: bind };
  if (typeof refreshIntervalMinutes === "number" && Number.isInteger(refreshIntervalMinutes) && refreshIntervalMinutes >= 0) {
    args.push("--refresh-interval-minutes", String(refreshIntervalMinutes));
    childEnv.PI_STATUSPAGE_REFRESH_INTERVAL_MINUTES = String(refreshIntervalMinutes);
  } else {
    delete childEnv.PI_STATUSPAGE_REFRESH_INTERVAL_MINUTES;
  }
  const outFd = fs.openSync(logFile, "a");
  try {
    const child = spawn("python3", args, {
      detached: true,
      stdio: ["ignore", outFd, outFd],
      env: childEnv,
    });
    child.unref();
    log.info(
      "spawned statuspage daemon bind=%s port=%d pid=%d repo=%s refresh_override=%s",
      bind,
      port,
      child.pid ?? 0,
      repoRoot ?? "none",
      refreshIntervalMinutes ?? "live-settings",
    );
  } catch (err: any) {
    log.error("statuspage spawn failed", { error: err?.message ?? String(err), port, bind });
  } finally {
    try {
      fs.closeSync(outFd);
    } catch {
      /* ignore */
    }
  }
}

function defaultStopPid(pid: number): boolean {
  if (!isProcessAlive(pid)) return false;
  try {
    process.kill(pid, "SIGTERM");
    log.info("sent SIGTERM to statuspage daemon pid=%d", pid);
    return true;
  } catch (err: any) {
    log.warn("failed to stop statuspage daemon pid=%d error=%s", pid, err?.message ?? String(err));
    return false;
  }
}

/** Register the built-in Status Page extension (`/statuspage`, `daemon_manage`, TUI link, PiDash event). */
export function registerStatuspage(pi: ExtensionAPI, opts: StatuspageRegisterOptions = {}): void {
  if (process.env.PI_SUBAGENT_CHILD === "1") return;
  if (shouldSkipOneshotRegister(log)) return;

  const supervisedPeer = isHeadlessChildSession();
  const projectCwd = process.cwd();
  const getSpCwd = (ctx?: any): string => (typeof ctx?.cwd === "string" && ctx.cwd ? ctx.cwd : projectCwd);
  const isStatuspageEnabled = (ctx?: any): boolean => Boolean(getSetting(getSpCwd(ctx), "statuspage_enable"));
  const resolveConfiguredPort = (ctx?: any): number =>
    Number(getSetting(getSpCwd(ctx), "statuspage_port")) || DEFAULT_STATUSPAGE_PORT;
  // Match `statuspage_server.py` bind precedence: PI_WS_BIND/global pi_ws_bind first,
  // then legacy PI_STATUSPAGE_BIND/statuspage_bind, so a hub reachable by remote Pi
  // sessions does not silently bind its Status Page to loopback only.
  //
  // `resolveSetting` reports an explicitly stored default as source "D", so inspect
  // the raw global file to distinguish an absent key from an explicit loopback bind
  // (the Python server treats key presence as authoritative).
  const resolveConfiguredBindInfo = (
    ctx?: any,
  ): { bind: string; remoteReadOnly: boolean } => {
    const cwd = getSpCwd(ctx);
    const wsEnv = resolveSetting(cwd, "pi_ws_bind");
    if (wsEnv?.source === "E") {
      return {
        bind: parseBindAddress(wsEnv.value) ?? DEFAULT_BIND_ADDRESS,
        remoteReadOnly: true,
      };
    }
    const globalSettings = readSettingsFile(getGlobalSettingsPath());
    if (globalSettings && Object.prototype.hasOwnProperty.call(globalSettings, "pi_ws_bind")) {
      return {
        bind: parseBindAddress(globalSettings.pi_ws_bind) ?? DEFAULT_BIND_ADDRESS,
        remoteReadOnly: true,
      };
    }
    const statuspageEnv = resolveSetting(cwd, "statuspage_bind");
    if (statuspageEnv?.source === "E") {
      return {
        bind: parseBindAddress(statuspageEnv.value) ?? DEFAULT_BIND_ADDRESS,
        remoteReadOnly: false,
      };
    }
    if (globalSettings && Object.prototype.hasOwnProperty.call(globalSettings, "statuspage_bind")) {
      return {
        bind: parseBindAddress(globalSettings.statuspage_bind) ?? DEFAULT_BIND_ADDRESS,
        remoteReadOnly: false,
      };
    }
    return { bind: DEFAULT_BIND_ADDRESS, remoteReadOnly: false };
  };
  const resolveConfiguredBind = (ctx?: any): string => resolveConfiguredBindInfo(ctx).bind;
  // Forward an explicit env override (PI_STATUSPAGE_REFRESH_INTERVAL_MINUTES) to the daemon;
  // leave global-file/default unset so statuspage_server.py hot-reloads ~/.pi/pi-config-settings.json live.
  const resolveRefreshIntervalOverride = (ctx?: any): number | null => {
    const resolved = resolveSetting(getSpCwd(ctx), "statuspage_refresh_interval_minutes");
    if (
      resolved &&
      resolved.source === "E" &&
      typeof resolved.value === "number" &&
      Number.isInteger(resolved.value) &&
      resolved.value >= 0
    ) {
      return resolved.value;
    }
    return null;
  };
  const resolveProbeHost = (ctx?: any): string => resolveLocalProbeHost(resolveConfiguredBind(ctx));
  const lockfilePath = opts.lockfilePath ?? resolveStatuspageLockfilePath(opts.homeDir);
  const probeHealth = (p: number, hostOverride?: string) =>
    opts.probeHealthFn
      ? opts.probeHealthFn(p, hostOverride)
      : probeStatuspageHealth(p, hostOverride ?? resolveProbeHost(lastCtx));
  const spawnServer = opts.spawnServerFn ?? defaultSpawnServer;
  const stopPid = opts.stopPidFn ?? defaultStopPid;
  const registerRepo = (port: number, repoRoot: string, label: string, hostOverride?: string) =>
    opts.registerRepoFn
      ? opts.registerRepoFn(port, repoRoot, label, hostOverride)
      : registerRepoWithStatuspage(port, repoRoot, label, hostOverride ?? resolveProbeHost(lastCtx));
  const resolveRoot = opts.resolveRepoRootFn ?? findGitRepoRoot;
  const sleep = opts.sleepFn ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const fetchRemoteRepos = (port: number, host?: string) =>
    opts.fetchStatuspageReposFn
      ? opts.fetchStatuspageReposFn(port, host)
      : fetchStatuspageRepos(port, host ?? "127.0.0.1");
  const fetchRemoteStatuspagePort = (host: string, hubPort: number, secure: boolean) =>
    opts.fetchRemoteStatuspagePortFn
      ? opts.fetchRemoteStatuspagePortFn(host, hubPort, secure)
      : fetchHubStatuspagePort(host, hubPort, secure);
  const resolveRemoteTarget = async (cwd: string): Promise<StatuspageRemoteTarget | null> => {
    if (!isRemoteHubMode(cwd)) return null;
    const remote = getRemoteHubConfig(cwd);
    if (!remote?.url) return null;
    const hubTarget = resolveRemoteHubHttpTarget(remote.url);
    if (!hubTarget) return null;
    const fallbackPort = resolveConfiguredPort(lastCtx);
    let discoveredPort: number | null = null;
    try {
      discoveredPort = await fetchRemoteStatuspagePort(hubTarget.host, hubTarget.port, hubTarget.secure);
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
    return resolveRemoteStatuspageTarget(remote.url, statuspagePort);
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
          settingKey: "statuspage_bind",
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
    if (isInsideTempDir(cwd, opts.tempRoots)) {
      log.debug("statuspage_skip_auto_register_temp_dir", { cwd });
      return null;
    }
    const root = resolveRoot(cwd);
    if (!root) {
      log.debug("statuspage_skip_auto_register_non_git", { cwd });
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

  function resolveActualRunningBind(
    running: { health: StatuspageHealth; lock: StatuspageLockInfo | null },
    ctx?: any,
  ): string {
    return (
      parseBindAddress(running.health.bind) ??
      parseBindAddress(running.lock?.bind) ??
      resolveDetectedBind(running, ctx)
    );
  }

  async function startDaemon(
    ctx: any,
    notifyProgress: boolean,
    expectedGen?: number,
  ): Promise<DaemonActionResult> {
    const cwd = ctx?.cwd || process.cwd();
    if (isRemoteHubMode(cwd)) {
      log.info("statuspage_spawn_skipped_remote_hub_mode", { cwd });
      return {
        ok: false,
        running: false,
        port: null,
        disabled: true,
        text: "statuspage: skipped in remote_hub_mode (local daemons are disabled).",
      };
    }
    stateEpoch++;
    const isStale = () => shutDown || (expectedGen !== undefined && expectedGen !== sessionGen);
    const configuredBind = resolveConfiguredBind(ctx);
    const existing = await detectRunning();
    if (isStale()) return { ok: false, running: false, port: null, text: "statuspage start superseded." };
    if (existing) {
      const existingBind = resolveActualRunningBind(existing, ctx);
      if (existingBind !== configuredBind && existing.health.pid) {
        log.info("statuspage_rebind_restart", {
          from: existingBind,
          to: configuredBind,
          port: existing.health.port,
          pid: existing.health.pid,
        });
        stopPid(existing.health.pid);
        try {
          if (fs.existsSync(lockfilePath)) fs.unlinkSync(lockfilePath);
        } catch {
          /* ignore */
        }
        await sleep(300);
        if (isStale()) return { ok: false, running: false, port: null, text: "statuspage start superseded." };
      } else {
        const detectedBind = resolveDetectedBind(existing, ctx);
        const reg = await ensureRegistered(existing.health.port, cwd, existing.probeHost);
        if (isStale()) return { ok: false, running: false, port: null, text: "statuspage start superseded." };
        stateEpoch++;
        activePort = existing.health.port;
        activeBind = detectedBind;
        activeSlug = reg.ok ? reg.slug : null;
        activeCwd = cwd;
        activePid = existing.health.pid ?? existing.lock?.pid ?? null;
        activeRegFailed = reg.attempted && !reg.ok;
        updateTuiSlot(ctx);
        emitInfo();
        const url = buildStatuspageRepoUrl(activePort, activeSlug, activeBind);
        const regNote = reg.attempted && !reg.ok ? " (repo registration failed; showing hub root)" : "";
        return { ok: true, running: true, port: activePort, text: `statuspage is already running at ${url}${regNote}` };
      }
    }

    const repoRoot = resolveEligibleRepoRoot(cwd);
    const configuredPort = resolveConfiguredPort(ctx);
    const bindInfo = resolveConfiguredBindInfo(ctx);
    const configuredBindForSpawn = bindInfo.bind;
    const refreshOverride = resolveRefreshIntervalOverride(ctx);
    if (notifyProgress && ctx?.hasUI && isLiveExtensionCtx(ctx)) {
      const displayHost = configuredBindForSpawn.includes(":")
        ? `[${configuredBindForSpawn}]`
        : configuredBindForSpawn;
      ctx.ui.notify(`Starting statuspage on ${displayHost}:${configuredPort}…`, "info");
    }
    spawnServer(
      configuredPort,
      repoRoot,
      lockfilePath,
      configuredBindForSpawn,
      refreshOverride,
      bindInfo.remoteReadOnly,
    );
    const ready = await waitReady(configuredPort, STARTUP_WAIT_SECONDS);
    if (isStale()) return { ok: false, running: false, port: null, text: "statuspage start superseded." };
    if (!ready) {
      clearActiveState(ctx);
      return {
        ok: false,
        running: false,
        port: null,
        text: `statuspage failed to start on port ${configuredPort} — check ~/.pi/statuspage-server.log`,
      };
    }

    const reg = await ensureRegistered(configuredPort, cwd, resolveLocalProbeHost(configuredBind));
    if (isStale()) return { ok: false, running: false, port: null, text: "statuspage start superseded." };
    stateEpoch++;
    activePort = configuredPort;
    activeBind = configuredBind;
    activeSlug = reg.ok ? reg.slug : null;
    activeCwd = cwd;
    activePid = readStatuspageLockfile(lockfilePath)?.pid ?? null;
    activeRegFailed = reg.attempted && !reg.ok;
    updateTuiSlot(ctx);
    emitInfo();
    const url = buildStatuspageRepoUrl(activePort, activeSlug, activeBind);
    const regNote = reg.attempted && !reg.ok ? " (repo registration failed; showing hub root)" : "";
    return { ok: true, running: true, port: activePort, text: `statuspage running at ${url}${regNote}` };
  }

  async function stopDaemon(ctx: any): Promise<DaemonActionResult> {
    stateEpoch++;
    const running = await detectRunning();
    let stopped = false;
    if (running) {
      // Only signal a PID verified against the live healthy statuspage daemon (never a stale lock PID).
      const verifiedPid =
        running.health.pid ??
        (running.lock && running.health.port === running.lock.port && isProcessAlive(running.lock.pid)
          ? running.lock.pid
          : null);
      if (verifiedPid) {
        stopped = stopPid(verifiedPid);
      }
    }
    try {
      // Clean up lockfile whenever no healthy daemon remains (including stale locks from crashed runs).
      if (fs.existsSync(lockfilePath) && (!running || stopped)) {
        fs.unlinkSync(lockfilePath);
      }
    } catch {
      /* ignore */
    }
    clearActiveState(ctx);
    if (!running && !stopped) {
      return { ok: true, running: false, port: null, text: "statuspage is not running." };
    }
    return { ok: true, running: false, port: null, text: "statuspage stopped." };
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
    actionOpts?: { notifyProgress?: boolean },
  ): Promise<DaemonActionResult> {
    if (supervisedPeer && action !== "status") {
      return {
        ok: false,
        text: `Refused: statuspage "${action}" is blocked inside supervised COMS peers. Only read-only "status" is permitted.`,
      };
    }
    const actionCwd = ctx?.cwd || process.cwd();
    if (isRemoteHubMode(actionCwd)) {
      if (action === "stop") {
        const stopRes = await stopDaemon(ctx);
        return { ...stopRes, disabled: true };
      }
      if (action === "restart") {
        await stopDaemon(ctx);
        log.info("statuspage_action_skipped_remote_hub_mode", { action, cwd: actionCwd });
        return {
          ok: false,
          running: false,
          port: null,
          disabled: true,
          text: 'statuspage: stopped any lingering local daemon; "restart" is disabled in remote_hub_mode (local daemons are disabled).',
        };
      }
      log.info("statuspage_action_skipped_remote_hub_mode", { action, cwd: actionCwd });
      return {
        ok: action === "status",
        running: false,
        port: null,
        disabled: true,
        text:
          action === "status"
            ? "statuspage: disabled (remote_hub_mode — local daemons are not spawned)."
            : `statuspage: "${action}" skipped in remote_hub_mode (local daemons are disabled).`,
      };
    }
    const notifyProgress = actionOpts?.notifyProgress ?? false;
    if (action === "start") return startDaemon(ctx, notifyProgress);
    if (action === "stop") return stopDaemon(ctx);
    if (action === "restart") {
      await stopDaemon(ctx);
      await sleep(300);
      return startDaemon(ctx, notifyProgress);
    }
    return statusDaemon(ctx);
  }

  registerDaemonCommand(
    pi,
    "statuspage",
    (ctx) => isStatuspageEnabled(ctx),
    "statuspage_enable",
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
    if (!isLiveExtensionCtx(ctx) || !hasInteractiveTui(ctx) || !isStatuspageEnabled(ctx)) return;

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

    const repoRoot = resolveEligibleRepoRoot(cwd);
    let nextSlug: string | null = null;
    if (repoRoot) {
      const repos = await fetchRemoteRepos(target.port, target.host);
      if (shutDown || expectedGen !== sessionGen || epoch !== stateEpoch) return;
      nextSlug = resolveRegisteredStatuspageSlug(repos, repoRoot);
    }
    if (!isLiveExtensionCtx(ctx) || !hasInteractiveTui(ctx) || !isStatuspageEnabled(ctx)) return;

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
        repoRoot: repoRoot ?? null,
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
    if (!isStatuspageEnabled(ctx)) return;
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
      if (!isLiveExtensionCtx(ctx) || !hasInteractiveTui(ctx) || !isStatuspageEnabled(ctx)) return;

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
        if (!isLiveExtensionCtx(ctx) || !hasInteractiveTui(ctx) || !isStatuspageEnabled(ctx)) return;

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
    new Set(["pi_ws_bind", "statuspage_bind", "statuspage_port", "statuspage_enable"]),
    async ({ keys, cwd }) => {
      const ctx = lastCtx;
      if (isHeadlessChildSession() || (ctx != null && !hasInteractiveTui(ctx))) return;
      clearSettingsCache();
      const effectiveCtx = ctx ?? { cwd, hasUI: false, mode: "tui" };

      if (!isStatuspageEnabled(effectiveCtx)) {
        stopExternalSync();
        await stopDaemon(effectiveCtx);
        if (ctx?.hasUI && isLiveExtensionCtx(ctx)) {
          ctx.ui.notify("statuspage disabled and stopped.", "info");
        }
        return;
      }

      const nextBind = resolveConfiguredBind(effectiveCtx);
      const nextPort = resolveConfiguredPort(effectiveCtx);
      const needsRestart = keys.has("pi_ws_bind") || keys.has("statuspage_bind") || keys.has("statuspage_port");
      if (isRemoteHubMode(effectiveCtx.cwd || cwd)) {
        // Remote-hub mode never restarts a local daemon; refresh the hub link now
        // instead of clearing it and waiting for the next liveness poll.
        if (ctx && hasInteractiveTui(ctx)) {
          if (!livenessTimer) startExternalSync(ctx, sessionGen);
          void syncExternalStatus(sessionGen);
        }
        return;
      }
      const res = needsRestart
        ? await executeAction("restart", effectiveCtx, { notifyProgress: false })
        : await startDaemon(effectiveCtx, false);
      if (ctx && hasInteractiveTui(ctx) && !lockWatcher && !livenessTimer) {
        startExternalSync(ctx, sessionGen);
      }
      if (ctx?.hasUI && isLiveExtensionCtx(ctx)) {
        const effectivePort = res.port ?? nextPort;
        const displayHost = nextBind.includes(":") ? `[${nextBind}]` : nextBind;
        const displayUrl = buildStatuspageRepoUrl(effectivePort, activeSlug, nextBind);
        ctx.ui.notify(
          res.ok
            ? (needsRestart ? `statuspage rebound to ${displayHost}:${effectivePort} (${displayUrl})` : res.text)
            : res.text,
          res.ok ? "info" : "warning",
        );
      }
    },
    {
      debounceMs: opts.settingsDebounceMs,
      isDisposed: () => shutDown,
      getCtx: () => lastCtx,
    },
  );

  function syncSession(ctx: any, allowAutoSpawn: boolean): void {
    if (shutDown) return;
    stopExternalSync();
    const gen = ++sessionGen;
    stateEpoch++;
    lastCtx = ctx;
    const cwd = getSpCwd(ctx);
    if (isRemoteHubMode(cwd)) {
      log.info("statuspage_sync_remote_hub_mode", { cwd });
      if (!isStatuspageEnabled(ctx)) {
        clearActiveState(ctx);
        return;
      }
      if (hasInteractiveTui(ctx)) {
        startExternalSync(ctx, gen);
        void syncExternalStatus(gen);
      } else {
        clearActiveState(ctx);
      }
      return;
    }
    if (!isStatuspageEnabled(ctx)) return;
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
          const configuredBind = resolveConfiguredBind(ctx);
          const runningBind = resolveActualRunningBind(running, ctx);
          if (allowAutoSpawn && isInteractiveTui && runningBind !== configuredBind) {
            log.info("statuspage_session_rebind", {
              from: runningBind,
              to: configuredBind,
              port: running.health.port,
            });
            await startDaemon(ctx, false, gen);
            return;
          }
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
        if (allowAutoSpawn && isInteractiveTui && resolveEligibleRepoRoot(cwd)) {
          await startDaemon(ctx, false, gen);
        } else if (!shutDown && gen === sessionGen) {
          clearActiveState(ctx);
        }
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

  pi.on("session_start", (event, ctx) => {
    // Allow auto-spawn on initial startup/reload; on resume/fork/new attach & re-register cleanly.
    const reason = (event as { reason?: string } | null)?.reason;
    const allowAutoSpawn = !reason || reason === "startup" || reason === "reload";
    syncSession(ctx, allowAutoSpawn);
  });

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
