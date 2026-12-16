/**
 * Dedicated `#pr-ready` Status Page watcher & Discord transition alerter (#1827).
 *
 * Polls the local loopback Status Page hub (`GET /repos.json` — with `/api/repos`
 * fallback — plus per-repo `status.json`), detects transitions into
 * `merge_ready === true`, deduplicates alerts by `repo#prNumber@headSha` across
 * daemon restarts, posts color-coded green Embeds with `@mention` mobile push,
 * and silently edits posted alerts in place when PRs are merged or drop out of
 * ready.
 */

import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { createLogger } from "../shared/logger.ts";
import {
  isLoopbackBindAddress,
  isWildcardBindAddress,
  normalizeIpAddress,
  parseBindAddress,
  resolveLocalProbeHost,
} from "../shared/lan-host.ts";
import { getSetting } from "../orchestrator/project-settings.ts";
import type { PersistedPrAlertRecord } from "../shared/chat/chat-state.ts";
import { extractMentionUserIds } from "./discord-guild-channels.ts";

const defaultLog = createLogger("pidash-discord-pr-alerts");

export const DEFAULT_STATUSPAGE_PORT = 47145;
export const DEFAULT_PR_POLL_INTERVAL_MS = 30_000;
const READY_HEARTBEAT_REFRESH_MS = 24 * 60 * 60 * 1000;
const DEFAULT_HTTP_TIMEOUT_MS = 3_000;
const MAX_HTTP_BODY_BYTES = 4 * 1024 * 1024;
const MAX_LOCKFILE_BYTES = 4_096;
const DISCORD_EMBED_TITLE_LIMIT = 256;
const DISCORD_EMBED_FIELD_VALUE_LIMIT = 1024;

export const PR_READY_COLOR = 0x22c55e;
export const PR_MERGED_COLOR = 0x8b5cf6;
export const PR_UPDATED_COLOR = 0xf59e0b;

export interface PrAlertLogger {
  debug(message: string, data?: Record<string, unknown>): void;
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
  error(message: string, data?: Record<string, unknown>): void;
}

export interface DiscordEmbedField {
  name: string;
  value: string;
  inline?: boolean;
}

export interface DiscordEmbedPayload {
  title: string;
  url?: string;
  description?: string;
  color: number;
  fields?: DiscordEmbedField[];
  footer?: { text: string };
}

export interface DiscordAlertMessagePayload {
  content: string;
  embeds: DiscordEmbedPayload[];
  allowedMentions: {
    parse: string[];
    users: string[];
  };
}

export interface StatusPagePrCheck {
  name?: string;
  state?: string;
  bucket?: string;
}

export interface StatusPagePr {
  number: number;
  title: string;
  url: string;
  branch?: string | null;
  head?: string | null;
  head_short?: string | null;
  state?: string | null;
  stale?: boolean;
  draft?: boolean;
  mergeable?: string | null;
  merge_state_status?: string | null;
  merge_ready?: boolean;
  ready_for_user?: boolean;
  qodo_approved?: boolean;
  qodo_verdict?: string | null;
  ai_reviewer?: {
    active?: boolean;
    provider?: string | null;
    providers?: string[];
    approved?: boolean | null;
    verdict?: string | null;
  } | null;
  watched?: StatusPagePrCheck[];
  watched_failed?: string[];
  watched_pending?: string[];
  watched_total?: number;
  e2e_visible?: boolean;
  e2e_blocking?: boolean;
  e2e_all_green?: boolean;
  e2e_badge?: {
    kind?: string;
    text?: string;
    detail?: string;
    note?: string;
  } | null;
  threads_open?: number;
}

export interface StatusPageMergedPr {
  number: number;
  title?: string;
  url?: string;
  mergedAt?: string;
}

export interface StatusPageRepoSnapshot {
  repo: string;
  stale: boolean;
  prs: StatusPagePr[];
  merged: StatusPageMergedPr[];
}

export interface StatusPagePollResult {
  reachable: boolean;
  snapshots: StatusPageRepoSnapshot[];
  error?: string;
}

export interface StatusPageEndpoint {
  host: string;
  port: number;
}

// ── Pure helpers ─────────────────────────────────────────────────────────────

export function prAlertKey(repo: string, prNumber: number): string {
  return `${repo}#${prNumber}`;
}

export function prDedupKey(repo: string, prNumber: number, headSha: string): string {
  return `${repo}#${prNumber}@${headSha}`;
}

function truncateText(text: string, limit: number): string {
  const clean = text.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  if (clean.length <= limit) return clean;
  return `${clean.slice(0, Math.max(1, limit - 1)).trimEnd()}…`;
}

function safeHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function normalizeLocalPath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return null;
  if (/[\r\n\s]/.test(trimmed) || trimmed.includes("..")) return null;
  return trimmed;
}

function shortSha(sha: string | null | undefined, fallback?: string | null): string {
  const raw = String(sha || fallback || "").trim();
  return raw ? raw.slice(0, 8) : "unknown";
}

function toDiscordRelativeTs(nowMs: number): string {
  const unix = Math.max(0, Math.floor(nowMs / 1000));
  return `<t:${unix}:R>`;
}

/** Summarize Qodo / AI review status for the `#pr-ready` Embed. */
export function summarizeReview(pr: StatusPagePr): string {
  const ai = pr.ai_reviewer;
  if (ai && ai.active) {
    const providers = Array.isArray(ai.providers) && ai.providers.length > 0
      ? ai.providers.map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join(" + ")
      : (ai.provider ? ai.provider.charAt(0).toUpperCase() + ai.provider.slice(1) : "AI");
    if (ai.approved === true) return `${providers} approved`;
    if (ai.verdict && ai.verdict.trim()) return `${providers}: ${truncateText(ai.verdict, 80)}`;
    return `${providers} clean`;
  }
  if (pr.qodo_approved) return "Qodo approved";
  if (typeof pr.threads_open === "number") {
    return pr.threads_open === 0 ? "0 open threads" : `${pr.threads_open} open thread(s)`;
  }
  return "Approved";
}

/** Summarize CI checks for the `#pr-ready` Embed. */
export function summarizeCi(pr: StatusPagePr): string {
  const total = typeof pr.watched_total === "number" && pr.watched_total >= 0
    ? pr.watched_total
    : (Array.isArray(pr.watched) ? pr.watched.length : 0);
  const failed = Array.isArray(pr.watched_failed) ? pr.watched_failed.length : 0;
  const pending = Array.isArray(pr.watched_pending) ? pr.watched_pending.length : 0;
  if (total > 0) {
    const passed = Math.max(0, total - failed - pending);
    if (failed === 0 && pending === 0) return `${passed}/${total} passing`;
    const parts = [`${passed}/${total} passing`];
    if (failed > 0) parts.push(`${failed} failed`);
    if (pending > 0) parts.push(`${pending} pending`);
    return parts.join(" · ");
  }
  return "All green";
}

/** Summarize E2E status for the `#pr-ready` Embed. */
export function summarizeE2e(pr: StatusPagePr): string {
  const badgeText = typeof pr.e2e_badge?.text === "string" ? pr.e2e_badge.text.trim() : "";
  if (badgeText) return truncateText(badgeText, 80);
  if (pr.e2e_blocking === false && pr.e2e_visible === false) return "Not required";
  if (pr.e2e_all_green) return "All green";
  return pr.e2e_blocking ? "Green" : "Not required";
}

/** Derive a concise reason when a previously ready PR drops out of `merge_ready`. */
export function describeNotReadyReason(pr: StatusPagePr, previousHeadSha: string): string {
  const nextSha = String(pr.head || pr.head_short || "").trim();
  if (nextSha && previousHeadSha && nextSha !== previousHeadSha) {
    return "New commits pushed";
  }
  const mergeable = String(pr.mergeable || "").toUpperCase();
  const mergeState = String(pr.merge_state_status || "").toUpperCase();
  if (mergeable === "CONFLICTING" || mergeState === "DIRTY") {
    return "Merge conflict / dirty branch";
  }
  if (pr.draft) return "Converted to draft";
  if (Array.isArray(pr.watched_failed) && pr.watched_failed.length > 0) {
    return `Checks failing (${pr.watched_failed.slice(0, 2).join(", ")})`;
  }
  if (Array.isArray(pr.watched_pending) && pr.watched_pending.length > 0) {
    return `Checks pending (${pr.watched_pending.length})`;
  }
  return "Updated / no longer ready";
}

/** Build the green `#pr-ready` alert Embed with explicit `@mention` users for mobile push. */
export function buildPrReadyAlertMessage(opts: {
  repo: string;
  pr: StatusPagePr;
  mentionUserIds: Iterable<string>;
  nowMs: number;
  silent?: boolean;
}): DiscordAlertMessagePayload {
  const mentions = opts.silent ? [] : extractMentionUserIds(opts.mentionUserIds);
  const mentionPrefix = mentions.length > 0 ? `${mentions.map((id) => `<@${id}>`).join(" ")} ` : "";
  const title = truncateText(`✅ ${opts.repo} #${opts.pr.number} — ${opts.pr.title}`, DISCORD_EMBED_TITLE_LIMIT);
  const url = safeHttpUrl(opts.pr.url);
  const sha = shortSha(opts.pr.head, opts.pr.head_short);
  const branch = typeof opts.pr.branch === "string" && opts.pr.branch.trim() ? opts.pr.branch.trim() : null;
  const footerText = branch ? `${branch} · ${sha}` : `HEAD ${sha}`;

  const embed: DiscordEmbedPayload = {
    title,
    ...(url ? { url } : {}),
    description: `Ready to merge · ${toDiscordRelativeTs(opts.nowMs)}`,
    color: PR_READY_COLOR,
    fields: [
      { name: "Review", value: truncateText(summarizeReview(opts.pr), DISCORD_EMBED_FIELD_VALUE_LIMIT), inline: true },
      { name: "CI", value: truncateText(summarizeCi(opts.pr), DISCORD_EMBED_FIELD_VALUE_LIMIT), inline: true },
      { name: "E2E", value: truncateText(summarizeE2e(opts.pr), DISCORD_EMBED_FIELD_VALUE_LIMIT), inline: true },
    ],
    footer: { text: truncateText(footerText, 256) },
  };

  return {
    content: `${mentionPrefix}PR ready to merge`,
    embeds: [embed],
    allowedMentions: { parse: [], users: mentions },
  };
}

/** Build the silent in-place edit payload marking an alerted PR as **Merged**. */
export function buildPrMergedEditMessage(
  record: Pick<PersistedPrAlertRecord, "repo" | "prNumber" | "title" | "url" | "headSha">,
  nowMs: number,
): DiscordAlertMessagePayload {
  const title = truncateText(`🟣 Merged · ${record.repo} #${record.prNumber} — ${record.title}`, DISCORD_EMBED_TITLE_LIMIT);
  const url = safeHttpUrl(record.url);
  const embed: DiscordEmbedPayload = {
    title,
    ...(url ? { url } : {}),
    description: `Merged · ${toDiscordRelativeTs(nowMs)}`,
    color: PR_MERGED_COLOR,
    footer: { text: `HEAD ${shortSha(record.headSha)}` },
  };
  return {
    content: "",
    embeds: [embed],
    allowedMentions: { parse: [], users: [] },
  };
}

/** Build the silent in-place edit payload marking an alerted PR as **Updated / no longer ready**. */
export function buildPrNotReadyEditMessage(
  record: Pick<PersistedPrAlertRecord, "repo" | "prNumber" | "title" | "url" | "headSha">,
  reason: string,
  nowMs: number,
  updatedHeadSha?: string | null,
): DiscordAlertMessagePayload {
  const title = truncateText(
    `🔄 Updated / no longer ready · ${record.repo} #${record.prNumber} — ${record.title}`,
    DISCORD_EMBED_TITLE_LIMIT,
  );
  const url = safeHttpUrl(record.url);
  const sha = shortSha(updatedHeadSha || record.headSha);
  const embed: DiscordEmbedPayload = {
    title,
    ...(url ? { url } : {}),
    description: `${truncateText(reason, 200)} · ${toDiscordRelativeTs(nowMs)}`,
    color: PR_UPDATED_COLOR,
    footer: { text: `HEAD ${sha}` },
  };
  return {
    content: "",
    embeds: [embed],
    allowedMentions: { parse: [], users: [] },
  };
}

// ── Loopback Status Page client ──────────────────────────────────────────────

function readLockfileText(lockPath: string): string | null {
  try {
    const st = fs.lstatSync(lockPath);
    if (!st.isFile() || st.size > MAX_LOCKFILE_BYTES) return null;
    return fs.readFileSync(lockPath, "utf8");
  } catch {
    return null;
  }
}

function isLocalInterfaceAddress(
  ip: string,
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]>,
): boolean {
  const normalized = normalizeIpAddress(ip);
  if (!normalized) return false;
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (normalizeIpAddress(entry.address) === normalized) return true;
    }
  }
  return false;
}

/**
 * Return true only when `bind` is loopback/wildcard (which always resolves to loopback) OR
 * matches the user's explicit concrete `statuspage_bind` AND exists on a local network interface.
 */
function isVerifiedLocalBind(
  bind: string | undefined | null,
  configuredBind: string | null,
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
): boolean {
  const parsed = parseBindAddress(bind);
  if (!parsed) return false;
  if (isLoopbackBindAddress(parsed) || isWildcardBindAddress(parsed)) return true;
  if (!configuredBind) return false;
  const parsedConfigured = parseBindAddress(configuredBind);
  if (!parsedConfigured || isWildcardBindAddress(parsedConfigured)) return false;
  const normalized = normalizeIpAddress(parsed);
  if (!normalized || normalized !== normalizeIpAddress(parsedConfigured)) return false;
  return isLocalInterfaceAddress(normalized, interfaces);
}

/**
 * Resolve the local Status Page host & port from `~/.pi/statuspage-server.lock`,
 * `PI_STATUSPAGE_PORT`, `statuspage_port` setting, or the default port (`47145`).
 * Defaults strictly to loopback (`127.0.0.1`/`::1`) and only permits a concrete
 * non-loopback address when it matches both `statuspage_bind` and a local interface.
 */
export function resolveStatusPageEndpoint(opts: {
  homeDir?: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
  configuredBind?: string | null;
  interfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>;
} = {}): StatusPageEndpoint {
  const env = opts.env ?? process.env;
  const home = opts.homeDir ?? env.HOME ?? os.homedir();
  const cwd = opts.cwd ?? process.cwd();
  const lockPath = path.join(home, ".pi", "statuspage-server.lock");
  const interfaces = opts.interfaces ?? os.networkInterfaces();

  let port: number | null = null;
  let lockBind: string | null = null;

  const rawLock = readLockfileText(lockPath);
  if (rawLock) {
    try {
      const parsed = JSON.parse(rawLock) as Record<string, unknown>;
      const lockPort = Number(parsed?.port);
      if (Number.isInteger(lockPort) && lockPort > 0 && lockPort <= 65535) {
        port = lockPort;
      }
      if (typeof parsed?.bind === "string" && parsed.bind.trim()) {
        lockBind = parsed.bind.trim();
      }
    } catch {
      /* ignore malformed lockfile */
    }
  }

  if (port === null) {
    const envPort = Number(env.PI_STATUSPAGE_PORT);
    if (Number.isInteger(envPort) && envPort > 0 && envPort <= 65535) {
      port = envPort;
    } else {
      try {
        const settingPort = Number(getSetting(cwd, "statuspage_port"));
        if (Number.isInteger(settingPort) && settingPort > 0 && settingPort <= 65535) {
          port = settingPort;
        }
      } catch {
        /* ignore settings lookup errors */
      }
    }
  }

  let configuredBind: string | null = opts.configuredBind !== undefined ? (opts.configuredBind?.trim() || null) : null;
  if (opts.configuredBind === undefined) {
    try {
      const settingBind = getSetting(cwd, "statuspage_bind");
      if (typeof settingBind === "string" && settingBind.trim()) configuredBind = settingBind.trim();
    } catch {
      /* ignore settings lookup errors */
    }
  }

  const preferredBind = lockBind && isVerifiedLocalBind(lockBind, configuredBind, interfaces)
    ? lockBind
    : (configuredBind && isVerifiedLocalBind(configuredBind, configuredBind, interfaces) ? configuredBind : "127.0.0.1");
  const host = resolveLocalProbeHost(preferredBind);
  return { host, port: port ?? DEFAULT_STATUSPAGE_PORT };
}

interface HttpJsonResponse {
  ok: boolean;
  statusCode: number;
  body?: unknown;
  error?: string;
  networkError?: boolean;
}

function fetchLocalStatusPageJson(
  host: string,
  port: number,
  urlPath: string,
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
  verifyCtx?: { configuredBind: string | null; interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> },
): Promise<HttpJsonResponse> {
  const hostAllowed = isLoopbackBindAddress(host) || (
    verifyCtx !== undefined &&
    isVerifiedLocalBind(host, verifyCtx.configuredBind, verifyCtx.interfaces)
  );
  if (!hostAllowed) {
    return Promise.resolve({ ok: false, statusCode: 0, error: "non-local host rejected" });
  }
  const safePath = normalizeLocalPath(urlPath);
  if (!safePath) {
    return Promise.resolve({ ok: false, statusCode: 0, error: `invalid local path: ${urlPath}` });
  }

  return new Promise((resolve) => {
    let settled = false;
    const done = (result: HttpJsonResponse) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const req = http.request(
      {
        hostname: host,
        port,
        path: safePath,
        method: "GET",
        headers: { Accept: "application/json" },
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        const chunks: Buffer[] = [];
        let total = 0;

        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_HTTP_BODY_BYTES) {
            req.destroy();
            done({ ok: false, statusCode, error: "response exceeded size limit" });
            return;
          }
          chunks.push(chunk);
        });

        res.on("end", () => {
          if (statusCode !== 200) {
            done({ ok: false, statusCode, error: `HTTP ${statusCode}` });
            return;
          }
          const rawText = Buffer.concat(chunks).toString("utf8");
          try {
            done({ ok: true, statusCode, body: JSON.parse(rawText) });
          } catch (error) {
            done({ ok: false, statusCode, error: `invalid JSON: ${String(error)}` });
          }
        });

        res.on("error", (error) => {
          done({ ok: false, statusCode, error: String(error), networkError: true });
        });
      },
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy();
      done({ ok: false, statusCode: 0, error: "request timed out", networkError: true });
    });

    req.on("socket", (socket) => {
      if (typeof socket.unref === "function") socket.unref();
    });

    req.on("error", (error) => {
      done({ ok: false, statusCode: 0, error: String(error), networkError: true });
    });

    req.end();
  });
}

function parseRepoSnapshot(raw: unknown, fallbackRepo: string): StatusPageRepoSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const repo = typeof rec.repo === "string" && rec.repo.trim() ? rec.repo.trim() : fallbackRepo;
  if (!repo) return null;
  const prs: StatusPagePr[] = Array.isArray(rec.prs)
    ? rec.prs.filter((item): item is StatusPagePr => {
        if (!item || typeof item !== "object") return false;
        const num = (item as Record<string, unknown>).number;
        return typeof num === "number" && Number.isInteger(num) && num > 0;
      })
    : [];
  const merged: StatusPageMergedPr[] = Array.isArray(rec.merged)
    ? rec.merged.filter((item): item is StatusPageMergedPr => {
        if (!item || typeof item !== "object") return false;
        const num = (item as Record<string, unknown>).number;
        return typeof num === "number" && Number.isInteger(num) && num > 0;
      })
    : [];
  return {
    repo,
    stale: rec.stale === true,
    prs,
    merged,
  };
}

/**
 * Poll the local loopback Status Page hub for every tracked repository's `status.json`.
 * Uses `GET /repos.json` (canonical Status Page hub route) with a 404 fallback to
 * `GET /api/repos`. Never contacts non-loopback addresses and fails soft when stopped.
 */
export async function fetchStatusPageSnapshots(opts: {
  homeDir?: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
  configuredBind?: string | null;
  interfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>;
  timeoutMs?: number;
  log?: PrAlertLogger;
} = {}): Promise<StatusPagePollResult> {
  const log = opts.log ?? defaultLog;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const interfaces = opts.interfaces ?? os.networkInterfaces();
  let configuredBind: string | null = opts.configuredBind !== undefined ? (opts.configuredBind?.trim() || null) : null;
  if (opts.configuredBind === undefined) {
    try {
      const settingBind = getSetting(opts.cwd ?? process.cwd(), "statuspage_bind");
      if (typeof settingBind === "string" && settingBind.trim()) configuredBind = settingBind.trim();
    } catch {
      /* ignore settings lookup errors */
    }
  }
  const verifyCtx = { configuredBind, interfaces };
  const { host, port } = resolveStatusPageEndpoint({ ...opts, configuredBind, interfaces });

  let reposRes = await fetchLocalStatusPageJson(host, port, "/repos.json", timeoutMs, verifyCtx);
  if (!reposRes.ok && reposRes.statusCode === 404) {
    reposRes = await fetchLocalStatusPageJson(host, port, "/api/repos", timeoutMs, verifyCtx);
  }
  if (!reposRes.ok) {
    if (!reposRes.networkError) {
      log.warn("statuspage repo list returned error", { host, port, statusCode: reposRes.statusCode, error: reposRes.error });
    }
    return { reachable: false, snapshots: [], error: reposRes.error };
  }

  const reposBody = reposRes.body as Record<string, unknown> | unknown[] | null;
  const rawRepos = Array.isArray(reposBody)
    ? reposBody
    : (reposBody && typeof reposBody === "object" && Array.isArray(reposBody.repos) ? reposBody.repos : []);

  const snapshots: StatusPageRepoSnapshot[] = [];
  for (const item of rawRepos) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    const slug = typeof entry.slug === "string" ? entry.slug.trim() : "";
    const fallbackName =
      (typeof entry.name === "string" && entry.name.trim()) ||
      (typeof entry.label === "string" && entry.label.trim()) ||
      slug;
    const rawStatusUrl = typeof entry.status_url === "string" && entry.status_url.trim()
      ? entry.status_url.trim()
      : (slug ? `/r/${encodeURIComponent(slug)}/status.json` : null);
    const statusPath = normalizeLocalPath(rawStatusUrl);
    if (!statusPath) {
      log.warn("skipping statuspage repo with unsafe status_url", { slug, rawStatusUrl });
      continue;
    }

    const statusRes = await fetchLocalStatusPageJson(host, port, statusPath, timeoutMs, verifyCtx);
    if (!statusRes.ok) {
      log.debug("failed to fetch repo status.json", { repo: fallbackName, statusPath, error: statusRes.error });
      continue;
    }
    const parsed = parseRepoSnapshot(statusRes.body, fallbackName);
    if (parsed) snapshots.push(parsed);
  }

  return { reachable: true, snapshots };
}

// ── Stateful PR alert watcher ────────────────────────────────────────────────

/** Result of editing a previously posted Discord alert message (`"not_found"` signals permanent deletion). */
export type PrAlertEditResult = boolean | "not_found";

export interface PrAlertWatcherPort {
  ensureChannelId: () => Promise<string | null>;
  sendAlert: (channelId: string, payload: DiscordAlertMessagePayload) => Promise<string | null>;
  editAlert: (channelId: string, messageId: string, payload: DiscordAlertMessagePayload) => Promise<PrAlertEditResult>;
  getMentionUserIds: () => string[];
  initialAlerts?: Record<string, PersistedPrAlertRecord>;
  onAlertsChanged?: (alerts: Record<string, PersistedPrAlertRecord>) => void;
  fetchSnapshots?: () => Promise<StatusPagePollResult>;
  pollIntervalMs?: number;
  now?: () => number;
  setIntervalFn?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearIntervalFn?: (handle: ReturnType<typeof setInterval>) => void;
  log?: PrAlertLogger;
}

export interface PrAlertWatcher {
  start(): void;
  pollOnce(): Promise<void>;
  getTrackedAlerts(): Record<string, PersistedPrAlertRecord>;
  stop(): void;
}

export function createPrAlertWatcher(port: PrAlertWatcherPort): PrAlertWatcher {
  const log = port.log ?? defaultLog;
  const now = () => (port.now ? port.now() : Date.now());
  const pollIntervalMs = Math.max(1_000, port.pollIntervalMs ?? DEFAULT_PR_POLL_INTERVAL_MS);
  const fetchSnapshots = port.fetchSnapshots ?? (() => fetchStatusPageSnapshots({ log }));
  const scheduleInterval = port.setIntervalFn ?? ((fn, ms) => {
    const handle = setInterval(fn, ms);
    if (typeof (handle as { unref?: () => void })?.unref === "function") {
      (handle as { unref: () => void }).unref();
    }
    return handle;
  });
  const cancelInterval = port.clearIntervalFn ?? ((handle) => clearInterval(handle));

  const alerts = new Map<string, PersistedPrAlertRecord>();
  if (port.initialAlerts) {
    for (const [key, rec] of Object.entries(port.initialAlerts)) {
      if (key && rec?.repo && rec?.prNumber && rec?.channelId && rec?.messageId) {
        alerts.set(key, { ...rec });
      }
    }
  }

  let timer: ReturnType<typeof setInterval> | null = null;
  let inFlight: Promise<void> | null = null;
  let disposed = false;
  let statusPageOffline = false;

  function snapshotAlerts(): Record<string, PersistedPrAlertRecord> {
    const out: Record<string, PersistedPrAlertRecord> = {};
    for (const [key, rec] of alerts.entries()) {
      out[key] = { ...rec };
    }
    return out;
  }

  async function runPoll(): Promise<void> {
    if (disposed) return;

    let result: StatusPagePollResult;
    try {
      result = await fetchSnapshots();
    } catch (error) {
      result = { reachable: false, snapshots: [], error: String(error) };
    }
    if (disposed) return;

    if (!result.reachable) {
      if (!statusPageOffline) {
        statusPageOffline = true;
        log.debug("statuspage unavailable; failing soft for #pr-ready alerts", { error: result.error ?? "unreachable" });
      }
      return;
    }

    if (statusPageOffline) {
      statusPageOffline = false;
      log.info("statuspage connection restored for #pr-ready alerts", { repos: result.snapshots.length });
    }

    let dirty = false;
    let resolvedChannelId: string | null | undefined;
    const getChannelId = async (): Promise<string | null> => {
      if (resolvedChannelId !== undefined) return resolvedChannelId;
      resolvedChannelId = await port.ensureChannelId().catch((error: unknown) => {
        log.warn("failed to ensure #pr-ready channel", { error: String(error) });
        return null;
      });
      return resolvedChannelId;
    };

    const tryEditAlert = async (
      channelId: string,
      messageId: string,
      payload: DiscordAlertMessagePayload,
      context: Record<string, unknown>,
    ): Promise<PrAlertEditResult> => {
      try {
        return await port.editAlert(channelId, messageId, payload);
      } catch (error: unknown) {
        log.warn("failed to edit #pr-ready alert message", { ...context, channelId, messageId, error: String(error) });
        return false;
      }
    };

    for (const snapshot of result.snapshots) {
      if (disposed) return;
      if (snapshot.stale) {
        log.debug("skipping stale statuspage snapshot for #pr-ready reconciliation", { repo: snapshot.repo });
        continue;
      }

      const openByNumber = new Map<number, StatusPagePr>();
      const mergedNumbers = new Set<number>();
      for (const m of snapshot.merged) {
        if (m && typeof m.number === "number") mergedNumbers.add(m.number);
      }
      for (const pr of snapshot.prs) {
        openByNumber.set(pr.number, pr);
        if (String(pr.state || "").toUpperCase() === "MERGED") {
          mergedNumbers.add(pr.number);
        }
      }

      // 1. Detect new transitions into merge_ready === true
      for (const pr of snapshot.prs) {
        if (disposed) return;
        if (pr.stale === true) continue;
        if (pr.merge_ready !== true) continue;
        if (mergedNumbers.has(pr.number)) continue;

        const key = prAlertKey(snapshot.repo, pr.number);
        const headSha = String(pr.head || pr.head_short || "").trim();
        const existing = alerts.get(key);
        const ts = now();

        const channelId = await getChannelId();
        if (!channelId || disposed) continue;

        if (existing && existing.headSha === headSha && existing.channelId === channelId) {
          if (existing.status === "ready") {
            if (ts - existing.updatedAt >= READY_HEARTBEAT_REFRESH_MS) {
              alerts.set(key, { ...existing, updatedAt: ts });
              dirty = true;
            }
            continue;
          }
          // Same repo#prNumber@headSha recovered from transient non-ready: restore silently without re-pinging.
          const restorePayload = buildPrReadyAlertMessage({
            repo: snapshot.repo,
            pr,
            mentionUserIds: [],
            nowMs: ts,
            silent: true,
          });
          const editRes = await tryEditAlert(existing.channelId, existing.messageId, restorePayload, { key, action: "restore" });
          if (editRes === true) {
            alerts.set(key, {
              ...existing,
              title: pr.title || existing.title,
              url: pr.url || existing.url,
              status: "ready",
              updatedAt: ts,
            });
            dirty = true;
            continue;
          }
          if (editRes === false) {
            // Transient Discord failure: retry restore on the next poll instead of posting a duplicate.
            continue;
          }
          // Original message was permanently deleted ("not_found"): fall through to post a fresh alert.
        }

        // If a previous green alert exists for an older headSha (PR pushed and immediately ready again),
        // silently mark the superseded message as updated before replacing the record; retry on transient failure.
        if (existing && existing.status === "ready" && existing.headSha !== headSha) {
          const supersededPayload = buildPrNotReadyEditMessage(
            existing,
            `Superseded by new commits (${shortSha(headSha)})`,
            ts,
            headSha,
          );
          const editRes = await tryEditAlert(existing.channelId, existing.messageId, supersededPayload, { key, action: "supersede" });
          if (editRes === false) continue;
        }

        const payload = buildPrReadyAlertMessage({
          repo: snapshot.repo,
          pr,
          mentionUserIds: port.getMentionUserIds(),
          nowMs: ts,
        });
        const messageId = await port.sendAlert(channelId, payload).catch((error: unknown) => {
          log.warn("failed to send #pr-ready alert", { key, headSha, error: String(error) });
          return null;
        });
        if (!messageId) continue;

        alerts.set(key, {
          repo: snapshot.repo,
          prNumber: pr.number,
          headSha,
          channelId,
          messageId,
          title: pr.title || `PR #${pr.number}`,
          url: pr.url || "",
          status: "ready",
          alertedAt: ts,
          updatedAt: ts,
        });
        dirty = true;
        log.info("posted #pr-ready alert", {
          dedupKey: prDedupKey(snapshot.repo, pr.number, headSha),
          channelId,
          messageId,
        });
      }

      // 2. Reconcile previously alerted PRs in this repo (merged or dropped out of ready)
      for (const [key, record] of [...alerts.entries()]) {
        if (disposed) return;
        if (record.repo !== snapshot.repo) continue;
        if (record.status === "merged") continue;

        const ts = now();
        if (mergedNumbers.has(record.prNumber)) {
          const payload = buildPrMergedEditMessage(record, ts);
          const editRes = await tryEditAlert(record.channelId, record.messageId, payload, { key, action: "merged" });
          if (editRes === false) continue;
          alerts.set(key, { ...record, status: "merged", updatedAt: ts });
          dirty = true;
          log.info("updated #pr-ready alert to merged", { key, messageId: record.messageId });
          continue;
        }

        if (record.status !== "ready") continue;

        const openPr = openByNumber.get(record.prNumber);
        if (!openPr) {
          const payload = buildPrNotReadyEditMessage(record, "Closed or no longer open", ts);
          const editRes = await tryEditAlert(record.channelId, record.messageId, payload, { key, action: "closed" });
          if (editRes === false) continue;
          alerts.set(key, { ...record, status: "updated", updatedAt: ts });
          dirty = true;
          log.info("updated #pr-ready alert to no longer open", { key, messageId: record.messageId });
          continue;
        }

        if (openPr.stale === true) {
          log.debug("skipping stale PR card during #pr-ready reconciliation", { key });
          continue;
        }

        if (openPr.merge_ready !== true) {
          const reason = describeNotReadyReason(openPr, record.headSha);
          const updatedRecord: PersistedPrAlertRecord = {
            ...record,
            title: openPr.title || record.title,
            url: openPr.url || record.url,
            status: "updated",
            updatedAt: ts,
          };
          const payload = buildPrNotReadyEditMessage(updatedRecord, reason, ts, openPr.head || openPr.head_short);
          const editRes = await tryEditAlert(record.channelId, record.messageId, payload, { key, action: "not_ready", reason });
          if (editRes === false) continue;
          alerts.set(key, updatedRecord);
          dirty = true;
          log.info("updated #pr-ready alert to no longer ready", { key, reason, messageId: record.messageId });
        }
      }
    }

    if (dirty && !disposed) {
      port.onAlertsChanged?.(snapshotAlerts());
    }
  }

  function pollOnce(): Promise<void> {
    if (disposed) return Promise.resolve();
    if (inFlight) return inFlight;
    inFlight = runPoll().finally(() => {
      inFlight = null;
    });
    return inFlight;
  }

  function start(): void {
    if (disposed || timer) return;
    log.info("started #pr-ready statuspage watcher", { pollIntervalMs });
    timer = scheduleInterval(() => {
      void pollOnce();
    }, pollIntervalMs);
    void pollOnce();
  }

  function stop(): void {
    disposed = true;
    if (timer) {
      cancelInterval(timer);
      timer = null;
    }
  }

  return {
    start,
    pollOnce,
    getTrackedAlerts: snapshotAlerts,
    stop,
  };
}
