/**
 * Sole authoritative Usage writer for `pi-ws-server`.
 *
 * Receives idempotent turn-level usage events from every connected Pi session
 * (local native, local Podman peer, remote native, remote Podman peer) and
 * persists them into the Status Page usage database
 * (`~/.pi/statuspage/usage.db`). The legacy local JSONL scanner is gone:
 * `usage_events` is the idempotency ledger and `indexed_files` / `usage_buckets`
 * remain the read model queried by Status Page and PiDash.
 *
 * Zero `@earendil-works/*` or `typebox` runtime imports.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createLogger } from "../../extensions/shared/logger.ts";
import type { WsHubDomainHandler, WsHubEventContext, WsHubHttpContext } from "./hub.ts";
import { isOpaqueUsageProjectKey, redactUsageProjectKeyForRemote, usageProjectKeyDigest } from "./usage-redaction.ts";

const log = createLogger("pi-ws-usage");

const BUSY_TIMEOUT_MS = 5000;
const MAX_BATCH_RECORDS = 500;
const MAX_SAFE_INT = 1_000_000_000_000;
const MAX_SAFE_COST_USD = 1_000_000_000_000;
const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const USAGE_SESSION_PATH_PREFIX = "ws-session://";

export type UsagePeriod = "all" | "today" | "7d" | "30d";

export interface UsageRecordInput {
  sessionId: string;
  entryId: string;
  ts: string;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  cwd?: string;
  project?: string;
  sessionName?: string;
  isPeer?: boolean;
  parentSessionId?: string;
  kind?: string;
  /** `hit`, or why most of the repeated input was not cached; absent when it was not judged. */
  cacheResult?: string;
  reasoningTokens?: number;
  totalTokens?: number;
}

export interface UsageQueryParams {
  period?: string | null;
  from?: string | null;
  to?: string | null;
  days?: string | null;
  project?: string | null;
  model?: string | null;
  sessionId?: string | null;
  activeDaysProject?: string | null;
  activeDaysSession?: string | null;
}

export interface UsageHandlerOptions {
  /** Explicit DB path (tests). `null` disables persistence (in-memory). */
  dbPath?: string | null;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** Called after a successful commit with the entry IDs the peer may mark synced. */
  sendAck?: (sessionId: string, entryIds: string[]) => void;
}

interface NormalizedUsageRecord extends UsageRecordInput {
  sessionId: string;
  entryId: string;
  ts: string;
  day: string;
  provider: string;
  model: string;
  kind: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  costUsd: number;
  cwd: string;
  project: string;
  sessionName: string;
  isPeer: boolean;
  parentSessionId: string;
}

interface UsageEventRow {
  file_path: string;
  day: string;
  provider: string;
  model: string;
  kind: string;
  turns: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
  cost_usd: number;
  project_key: string;
  project_name: string;
  session_id: string;
  session_cwd: string;
  session_name: string;
  first_ts: string;
  last_ts: string;
  is_peer: number;
  parent_session_id: string;
  parent_project: string;
  machine: string;
  remote: number;
}

export interface UsageDomainHandler extends WsHubDomainHandler {
  readonly domain: "usage";
  readonly dbPath: string;
  queryUsage(params: UsageQueryParams, ctx?: { remoteCaller?: boolean }): Record<string, unknown>;
  ingestRecords(records: readonly UsageRecordInput[], meta: UsageRecordAttribution): { inserted: number; duplicates: number };
}

export interface UsageRecordAttribution {
  sessionId: string;
  cwd?: string;
  project?: string;
  sessionName?: string;
  /** The coms name of a peer. It wins over the title of its session, which changes. */
  peerName?: string;
  isPeer?: boolean;
  parentSessionId?: string;
  machine?: string | null;
  remote?: boolean;
}

function finiteInt(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(MAX_SAFE_INT, Math.floor(n));
}

function finiteCost(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(MAX_SAFE_COST_USD, n);
}

function cleanString(value: unknown, maxLen: number, fallback = ""): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function normalizeTimestamp(raw: unknown, nowMs: number): string {
  if (typeof raw === "string" && raw.trim()) {
    const trimmed = raw.trim();
    if (ISO_DAY_RE.test(trimmed)) return trimmed;
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
    return trimmed;
  }
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    const ms = raw > 1e11 ? raw : raw * 1000;
    return new Date(ms).toISOString();
  }
  return new Date(nowMs).toISOString();
}

function localDayFromTs(ts: string, nowMs: number): string {
  if (ISO_DAY_RE.test(ts)) return ts;
  const parsed = Date.parse(ts);
  const d = Number.isFinite(parsed) ? new Date(parsed) : new Date(nowMs);
  const y = String(d.getFullYear()).padStart(4, "0");
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function normalizeProject(cwd: string, fallbackProject = ""): { projectKey: string; projectName: string } {
  const raw = (cwd || "").trim();
  if (raw) {
    let cleaned = raw.replace(/[\\/]+$/, "") || raw;
    const match = /^(.*?)[\\/]\.worktrees[\\/][^\\/]+(?:[\\/].*)?$/.exec(cleaned);
    if (match?.[1]) cleaned = match[1].replace(/[\\/]+$/, "") || match[1];
    const name = path.basename(cleaned) || cleaned;
    return { projectKey: cleaned, projectName: name };
  }
  const fallback = (fallbackProject || "").trim();
  if (fallback) return { projectKey: fallback, projectName: fallback.split(/[\\/]/).filter(Boolean).pop() || fallback };
  return { projectKey: "unknown", projectName: "unknown" };
}

function sessionFilePath(sessionId: string): string {
  return `${USAGE_SESSION_PATH_PREFIX}${encodeURIComponent(sessionId)}`;
}

function redactPathForRemote(value: string): string {
  const trimmed = value.replace(/[\\/]+$/, "");
  if (!trimmed) return value;
  const isAbsolute = trimmed.startsWith("/") || /^[A-Za-z]:[\\/]/.test(trimmed);
  if (!isAbsolute) return value;
  return path.posix.basename(trimmed.replaceAll("\\", "/")) || ".";
}

function safeJsonParse(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return raw as Record<string, unknown>;
}

function normalizeRecord(
  raw: unknown,
  attribution: UsageRecordAttribution,
  nowMs: number,
): NormalizedUsageRecord | null {
  const obj = safeJsonParse(raw);
  if (!obj) return null;
  const entryId = cleanString(obj.entryId ?? obj.entry_id ?? obj.messageId ?? obj.message_id, 512);
  if (!entryId) return null;
  const sessionId = cleanString(attribution.sessionId, 512);
  if (!sessionId) return null;

  const ts = normalizeTimestamp(obj.ts ?? obj.timestamp, nowMs);
  const provider = cleanString(obj.provider, 256, "unknown") || "unknown";
  const model = cleanString(obj.model, 256, "unknown") || "unknown";
  const isPeer = obj.isPeer === true || attribution.isPeer === true;
  const kind = cleanString(obj.kind, 64) || (isPeer ? "peer" : "assistant");
  const cwd = cleanString(obj.cwd ?? attribution.cwd, 4096);
  const project = cleanString(obj.project ?? attribution.project, 1024);
  const sessionName = cleanString(attribution.peerName || (obj.sessionName ?? attribution.sessionName), 512);
  const parentSessionId = cleanString(obj.parentSessionId ?? attribution.parentSessionId, 512);
  const inputTokens = finiteInt(obj.inputTokens ?? obj.input_tokens ?? obj.input);
  const outputTokens = finiteInt(obj.outputTokens ?? obj.output_tokens ?? obj.output);
  const cacheReadTokens = finiteInt(obj.cacheReadTokens ?? obj.cache_read_tokens ?? obj.cacheRead);
  const cacheWriteTokens = finiteInt(obj.cacheWriteTokens ?? obj.cache_write_tokens ?? obj.cacheWrite);
  const reasoningTokens = finiteInt(obj.reasoningTokens ?? obj.reasoning_tokens ?? obj.reasoning);
  const reportedTotal = finiteInt(obj.totalTokens ?? obj.total_tokens);
  const totalTokens = reportedTotal > 0 ? reportedTotal : inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
  const rawCost = obj.costUsd ?? obj.cost_usd ?? (safeJsonParse(obj.cost)?.total);
  const costUsd = finiteCost(rawCost);
  const cacheResult = cleanString(obj.cacheResult, 64);

  return {
    sessionId,
    entryId,
    ts,
    day: localDayFromTs(ts, nowMs),
    provider,
    model,
    kind,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    totalTokens,
    costUsd,
    cacheResult: /^[a-z]+(:[\w-]+)?$/.test(cacheResult) ? cacheResult : "",
    cwd,
    project,
    sessionName,
    isPeer,
    parentSessionId,
  };
}

function ensureSecureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    /* best effort */
  }
}

function chmodDbFiles(dbPath: string): void {
  if (dbPath === ":memory:") return;
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      fs.chmodSync(`${dbPath}${suffix}`, 0o600);
    } catch {
      /* file may not exist yet */
    }
  }
}

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  try {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>;
    return new Set(rows.map((r) => String(r.name ?? "")));
  } catch {
    return new Set();
  }
}

function tableExists(db: DatabaseSync, table: string): boolean {
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?").get(table) as
    | { name?: unknown }
    | undefined;
  return Boolean(row?.name);
}

function createIndexedFilesTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS indexed_files (
      path TEXT PRIMARY KEY,
      inode INTEGER NOT NULL DEFAULT 0,
      mtime_ns INTEGER NOT NULL DEFAULT 0,
      size INTEGER NOT NULL DEFAULT 0,
      byte_offset INTEGER NOT NULL DEFAULT 0,
      prefix_hash TEXT NOT NULL DEFAULT '',
      project_key TEXT NOT NULL,
      project_name TEXT NOT NULL,
      session_id TEXT NOT NULL DEFAULT '',
      session_cwd TEXT NOT NULL DEFAULT '',
      session_name TEXT NOT NULL DEFAULT '',
      first_ts TEXT NOT NULL DEFAULT '',
      last_ts TEXT NOT NULL DEFAULT '',
      source_kind TEXT NOT NULL DEFAULT 'host',
      is_peer INTEGER NOT NULL DEFAULT 0,
      parent_session_id TEXT NOT NULL DEFAULT '',
      machine TEXT NOT NULL DEFAULT '',
      remote INTEGER NOT NULL DEFAULT 0
    );
  `);
}

function createUsageBucketsTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS usage_buckets (
      file_path TEXT NOT NULL,
      day TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'assistant',
      turns INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      reasoning_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0.0,
      PRIMARY KEY (file_path, day, provider, model, kind),
      FOREIGN KEY (file_path) REFERENCES indexed_files(path) ON DELETE CASCADE
    );
  `);
}

function migrateLegacyUsageBuckets(db: DatabaseSync): void {
  if (!tableExists(db, "usage_buckets")) return;
  const cols = tableColumns(db, "usage_buckets");
  if (cols.has("kind")) return;

  // Legacy pre-`kind` table: preserve every historical row by copying into the
  // current composite-PK shape with kind='assistant' (the only kind that
  // existed before the column was introduced).
  const legacy = `usage_buckets_legacy_${Date.now()}`;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`ALTER TABLE usage_buckets RENAME TO ${legacy}`);
    createUsageBucketsTable(db);
    db.exec(`
      INSERT INTO usage_buckets (
        file_path, day, provider, model, kind, turns,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
        reasoning_tokens, total_tokens, cost_usd
      )
      SELECT
        file_path, day, provider, model, 'assistant', turns,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
        reasoning_tokens, total_tokens, cost_usd
      FROM ${legacy}
    `);
    db.exec(`DROP TABLE ${legacy}`);
    db.exec("COMMIT");
    log.info("usage_buckets_legacy_migrated", { table: legacy });
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* ignore */
    }
    throw err;
  }
}

function initSchema(db: DatabaseSync): void {
  db.exec("PRAGMA journal_mode = WAL");
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA foreign_keys = ON");

  createIndexedFilesTable(db);
  migrateLegacyUsageBuckets(db);
  createUsageBucketsTable(db);

  const fileCols = tableColumns(db, "indexed_files");
  const fileAlters: Array<[string, string]> = [
    ["prefix_hash", "TEXT NOT NULL DEFAULT ''"],
    ["source_kind", "TEXT NOT NULL DEFAULT 'host'"],
    ["is_peer", "INTEGER NOT NULL DEFAULT 0"],
    ["parent_session_id", "TEXT NOT NULL DEFAULT ''"],
    ["machine", "TEXT NOT NULL DEFAULT ''"],
    ["remote", "INTEGER NOT NULL DEFAULT 0"],
  ];
  for (const [name, decl] of fileAlters) {
    if (!fileCols.has(name)) db.exec(`ALTER TABLE indexed_files ADD COLUMN ${name} ${decl}`);
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS usage_events (
      session_id TEXT NOT NULL,
      entry_id TEXT NOT NULL,
      file_path TEXT NOT NULL,
      ts TEXT NOT NULL,
      day TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'assistant',
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      reasoning_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0.0,
      cwd TEXT NOT NULL DEFAULT '',
      project TEXT NOT NULL DEFAULT '',
      session_name TEXT NOT NULL DEFAULT '',
      is_peer INTEGER NOT NULL DEFAULT 0,
      parent_session_id TEXT NOT NULL DEFAULT '',
      machine TEXT NOT NULL DEFAULT '',
      remote INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      PRIMARY KEY (session_id, entry_id)
    );
    CREATE INDEX IF NOT EXISTS idx_usage_events_day ON usage_events(day);
    CREATE INDEX IF NOT EXISTS idx_usage_events_file_path ON usage_events(file_path);
    CREATE INDEX IF NOT EXISTS idx_usage_events_entry_id ON usage_events(entry_id);
    CREATE TABLE IF NOT EXISTS usage_session_state (
      session_id TEXT PRIMARY KEY,
      file_path TEXT NOT NULL,
      legacy_cutoff_ms INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_usage_buckets_day ON usage_buckets(day);
    CREATE INDEX IF NOT EXISTS idx_indexed_files_project_key ON indexed_files(project_key);
    CREATE INDEX IF NOT EXISTS idx_indexed_files_session_id ON indexed_files(session_id);
  `);
  if (!tableColumns(db, "usage_events").has("cache_result")) {
    db.exec("ALTER TABLE usage_events ADD COLUMN cache_result TEXT NOT NULL DEFAULT ''");
  }
}

function resolveDbPath(opts: UsageHandlerOptions): string {
  if (opts.dbPath !== undefined) return opts.dbPath || ":memory:";
  const env = opts.env ?? process.env;
  const explicit = (env.PI_WS_USAGE_DB ?? env.PI_STATUSPAGE_USAGE_DB ?? "").trim();
  if (explicit) return explicit;
  // Never touch the host ~/.pi from tests.
  if (env.NODE_TEST_CONTEXT !== undefined || env.PI_TEST_ISOLATED === "1") return ":memory:";
  return path.join(os.homedir(), ".pi", "statuspage", "usage.db");
}

function openDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ":memory:") {
    ensureSecureDir(path.dirname(dbPath));
    try {
      const fd = fs.openSync(dbPath, "a", 0o600);
      fs.closeSync(fd);
      fs.chmodSync(dbPath, 0o600);
    } catch {
      /* DatabaseSync will surface a useful open error below. */
    }
  }
  const db = new DatabaseSync(dbPath);
  initSchema(db);
  chmodDbFiles(dbPath);
  return db;
}

function finalizeModels(
  map: Map<string, Record<string, number | string>>,
  totalCost: number,
  totalTokens: number,
): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = [];
  for (const acc of map.values()) {
    const input = Number(acc.input_tokens) || 0;
    const cacheRead = Number(acc.cache_read_tokens) || 0;
    const cacheWrite = Number(acc.cache_write_tokens) || 0;
    const cost = Math.round((Number(acc.cost_usd) || 0) * 1e6) / 1e6;
    const tokens = Number(acc.total_tokens) || 0;
    const denom = input + cacheRead + cacheWrite;
    rows.push({
      ...acc,
      cost_usd: cost,
      cache_hit_pct: denom > 0 ? Math.round((1000 * cacheRead) / denom) / 10 : 0,
      share_pct:
        totalCost > 0
          ? Math.round((1000 * cost) / totalCost) / 10
          : totalTokens > 0
            ? Math.round((1000 * tokens) / totalTokens) / 10
            : 0,
    });
  }
  rows.sort(
    (a, b) =>
      (Number(b.cost_usd) || 0) - (Number(a.cost_usd) || 0) ||
      (Number(b.total_tokens) || 0) - (Number(a.total_tokens) || 0) ||
      String(a.provider).localeCompare(String(b.provider)) ||
      String(a.model).localeCompare(String(b.model)),
  );
  return rows;
}

function finalizeKinds(
  map: Map<string, Record<string, number | string>>,
  totalCost: number,
  totalTokens: number,
): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = [];
  for (const acc of map.values()) {
    const input = Number(acc.input_tokens) || 0;
    const cacheRead = Number(acc.cache_read_tokens) || 0;
    const cacheWrite = Number(acc.cache_write_tokens) || 0;
    const cost = Math.round((Number(acc.cost_usd) || 0) * 1e6) / 1e6;
    const tokens = Number(acc.total_tokens) || 0;
    const denom = input + cacheRead + cacheWrite;
    rows.push({
      ...acc,
      cost_usd: cost,
      cache_hit_pct: denom > 0 ? Math.round((1000 * cacheRead) / denom) / 10 : 0,
      share_pct:
        totalCost > 0
          ? Math.round((1000 * cost) / totalCost) / 10
          : totalTokens > 0
            ? Math.round((1000 * tokens) / totalTokens) / 10
            : 0,
    });
  }
  rows.sort(
    (a, b) =>
      (Number(b.cost_usd) || 0) - (Number(a.cost_usd) || 0) ||
      (Number(b.total_tokens) || 0) - (Number(a.total_tokens) || 0) ||
      String(a.kind).localeCompare(String(b.kind)),
  );
  return rows;
}

function sessionKeyForPath(sessionId: string, filePath: string): string {
  // Match Status Page's stable per-file key shape without exposing host paths.
  const digest = crypto.createHash("sha256").update(filePath).digest("hex").slice(0, 8);
  return `${sessionId}#${digest}`;
}

function resolveProjectKeyFilter(
  database: DatabaseSync,
  raw: string,
): { found: boolean; key: string } {
  if (!isOpaqueUsageProjectKey(raw)) return { found: true, key: raw };
  const rows = database.prepare("SELECT DISTINCT project_key FROM indexed_files").all() as Array<{
    project_key?: unknown;
  }>;
  for (const row of rows) {
    const key = String(row.project_key ?? "");
    if (key && usageProjectKeyDigest(key) === raw) return { found: true, key };
  }
  return { found: false, key: raw };
}

function validPeriod(raw: string): raw is UsagePeriod {
  return raw === "all" || raw === "today" || raw === "7d" || raw === "30d";
}

function parseIsoDay(raw: string | null | undefined, name: string): { ok: true; value: string | null } | { ok: false; error: string } {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  const cleaned = raw.trim();
  if (!cleaned) return { ok: true, value: null };
  if (!ISO_DAY_RE.test(cleaned)) return { ok: false, error: `Invalid ${name} date: ${JSON.stringify(raw)}; expected YYYY-MM-DD` };
  const [ys, ms, ds] = cleaned.split("-");
  const y = Number(ys);
  const m = Number(ms);
  const d = Number(ds);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() + 1 !== m || dt.getUTCDate() !== d) {
    return { ok: false, error: `Invalid ${name} date: ${JSON.stringify(raw)}; expected a valid calendar date YYYY-MM-DD` };
  }
  return { ok: true, value: cleaned };
}

function cutoffDayForPeriod(period: UsagePeriod, nowMs: number): string | null {
  if (period === "all") return null;
  const daysBack = period === "today" ? 0 : period === "7d" ? 6 : 29;
  const d = new Date(nowMs);
  const local = new Date(d.getFullYear(), d.getMonth(), d.getDate() - daysBack);
  return `${String(local.getFullYear()).padStart(4, "0")}-${String(local.getMonth() + 1).padStart(2, "0")}-${String(local.getDate()).padStart(2, "0")}`;
}

export interface CacheMissCause {
  cause: string;
  misses: number;
  uncached_tokens: number;
}

interface CacheResultRow {
  file_path: string;
  result: string;
  turns: number;
  uncached: number;
}

/** Prompt-cache misses of the turns that were judged, most expensive cause first. */
function summarizeCacheResults(rows: readonly CacheResultRow[]) {
  let judged = 0;
  const byCause = new Map<string, CacheMissCause>();
  for (const { result, turns, uncached } of rows) {
    judged += turns;
    if (result === "hit") continue;
    const cause = byCause.get(result) ?? { cause: result, misses: 0, uncached_tokens: 0 };
    cause.misses += turns;
    cause.uncached_tokens += uncached;
    byCause.set(result, cause);
  }
  const causes = [...byCause.values()].sort(
    (a, b) => b.uncached_tokens - a.uncached_tokens || b.misses - a.misses || a.cause.localeCompare(b.cause),
  );
  const misses = causes.reduce((sum, row) => sum + row.misses, 0);
  return {
    judged,
    misses,
    miss_pct: judged > 0 ? Math.round((1000 * misses) / judged) / 10 : 0,
    uncached_tokens: causes.reduce((sum, row) => sum + row.uncached_tokens, 0),
    causes,
  };
}

function emptyUsagePayload(period: UsagePeriod | "custom", from: string | null, to: string | null, nowMs: number) {
  return {
    period,
    date_range: { from, to },
    active_days: [] as string[],
    generated_at: new Date(nowMs).toISOString(),
    db_available: true,
    db_stats: { files_indexed: 0, files_updated: 0, sync_ms: 0 },
    totals: {
      cost_usd: 0,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      reasoning_tokens: 0,
      total_tokens: 0,
      cache_hit_pct: 0,
      turns: 0,
      sessions: 0,
      projects: 0,
    },
    cache_misses: summarizeCacheResults([]),
    models: [] as unknown[],
    kinds: [] as unknown[],
    projects: [] as unknown[],
  };
}

const PARENT_PROJECT_SQL = `COALESCE((
  SELECT p.project_name FROM indexed_files p
  WHERE f.parent_session_id <> '' AND p.session_id = f.parent_session_id
  ORDER BY p.last_ts DESC LIMIT 1
), '')`;

export function createUsageHandler(opts: UsageHandlerOptions = {}): UsageDomainHandler {
  const now = opts.now ?? Date.now;
  const dbPath = resolveDbPath(opts);
  let db: DatabaseSync | null = null;

  function getDb(): DatabaseSync {
    if (!db) db = openDatabase(dbPath);
    return db;
  }

  function queryUsage(params: UsageQueryParams, ctx: { remoteCaller?: boolean } = {}): Record<string, unknown> {
    const rawPeriod = (params.period ?? "all").trim().toLowerCase() || "all";
    if (!validPeriod(rawPeriod)) {
      return { __error: { status: 400, error: `invalid period: ${JSON.stringify(rawPeriod)}; expected one of all, today, 7d, 30d` } };
    }
    const parsedFrom = parseIsoDay(params.from, "from");
    if (!parsedFrom.ok) return { __error: { status: 400, error: parsedFrom.error } };
    const parsedTo = parseIsoDay(params.to, "to");
    if (!parsedTo.ok) return { __error: { status: 400, error: parsedTo.error } };
    if (parsedFrom.value && parsedTo.value && parsedFrom.value > parsedTo.value) {
      return { __error: { status: 400, error: `Invalid date range: from (${parsedFrom.value}) must be <= to (${parsedTo.value})` } };
    }
    let daysBack: number | null = null;
    if (params.days !== null && params.days !== undefined && String(params.days).trim() !== "") {
      const n = Number(params.days);
      if (!Number.isInteger(n) || n <= 0 || n > 3650) {
        return { __error: { status: 400, error: `invalid days: ${JSON.stringify(params.days)}; expected 1..3650` } };
      }
      daysBack = n - 1;
    }

    const nowMs = now();
    const hasCustomRange = parsedFrom.value !== null || parsedTo.value !== null || daysBack !== null;
    const period: UsagePeriod | "custom" = hasCustomRange ? "custom" : rawPeriod;
    const from = parsedFrom.value;
    const to = parsedTo.value;
    const cutoff = hasCustomRange
      ? daysBack !== null
        ? (() => {
            const d = new Date(nowMs);
            const local = new Date(d.getFullYear(), d.getMonth(), d.getDate() - daysBack);
            return `${String(local.getFullYear()).padStart(4, "0")}-${String(local.getMonth() + 1).padStart(2, "0")}-${String(local.getDate()).padStart(2, "0")}`;
          })()
        : null
      : cutoffDayForPeriod(rawPeriod, nowMs);

    const database = getDb();
    const fileCols = tableColumns(database, "indexed_files");
    const hasMachine = fileCols.has("machine");
    const hasRemote = fileCols.has("remote");
    const isPeerSelect = fileCols.has("is_peer") ? "f.is_peer" : "0";
    const parentSelect = fileCols.has("parent_session_id") ? "f.parent_session_id" : "''";
    // Looked up here: with a date filter the session that started the peer may be missing in the result.
    const parentProjectSelect = fileCols.has("parent_session_id") ? PARENT_PROJECT_SQL : "''";
    const machineSelect = hasMachine ? "f.machine" : "''";
    const remoteSelect = hasRemote ? "f.remote" : "0";

    const where: string[] = [];
    const sqlParams: Array<string | number> = [];
    if (from) {
      where.push("b.day >= ?");
      sqlParams.push(from);
    }
    if (to) {
      where.push("b.day <= ?");
      sqlParams.push(to);
    }
    if (cutoff && (daysBack !== null ? !from && !to : !hasCustomRange)) {
      where.push("b.day >= ?");
      sqlParams.push(cutoff);
    }
    if (params.project?.trim()) {
      const projectFilter = resolveProjectKeyFilter(database, params.project.trim());
      if (!projectFilter.found) {
        where.push("1 = 0");
      } else {
        where.push("f.project_key = ?");
        sqlParams.push(projectFilter.key);
      }
    }
    if (params.model?.trim()) {
      where.push("b.model = ?");
      sqlParams.push(params.model.trim());
    }
    if (params.sessionId?.trim()) {
      const sid = params.sessionId.trim();
      if (sid.includes("#")) {
        const paths = database.prepare("SELECT path, session_id FROM indexed_files").all() as Array<{
          path?: unknown;
          session_id?: unknown;
        }>;
        const matching = paths
          .filter((r) => sessionKeyForPath(String(r.session_id ?? ""), String(r.path ?? "")) === sid)
          .map((r) => String(r.path ?? ""))
          .filter(Boolean);
        if (matching.length === 0) {
          where.push("1 = 0");
        } else {
          where.push(`f.path IN (${matching.map(() => "?").join(",")})`);
          sqlParams.push(...matching);
        }
      } else {
        where.push("f.session_id = ?");
        sqlParams.push(sid);
      }
    }

    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const rows = database
      .prepare(
        `
        SELECT
          f.path AS file_path,
          f.project_key AS project_key,
          f.project_name AS project_name,
          f.session_id AS session_id,
          f.session_cwd AS session_cwd,
          f.session_name AS session_name,
          f.first_ts AS first_ts,
          f.last_ts AS last_ts,
          ${isPeerSelect} AS is_peer,
          ${parentSelect} AS parent_session_id,
          ${parentProjectSelect} AS parent_project,
          ${machineSelect} AS machine,
          ${remoteSelect} AS remote,
          b.provider AS provider,
          b.model AS model,
          b.kind AS kind,
          TOTAL(b.turns) AS turns,
          TOTAL(b.input_tokens) AS input_tokens,
          TOTAL(b.output_tokens) AS output_tokens,
          TOTAL(b.cache_read_tokens) AS cache_read_tokens,
          TOTAL(b.cache_write_tokens) AS cache_write_tokens,
          TOTAL(b.reasoning_tokens) AS reasoning_tokens,
          TOTAL(b.total_tokens) AS total_tokens,
          TOTAL(b.cost_usd) AS cost_usd
        FROM usage_buckets b
        JOIN indexed_files f ON f.path = b.file_path
        ${whereSql}
        GROUP BY f.path, b.provider, b.model, b.kind
        `,
      )
      .all(...sqlParams) as unknown as UsageEventRow[];

    const activeDaysWhere: string[] = [];
    const activeDaysParams: string[] = [];
    const scopedProject = (params.activeDaysProject ?? params.project ?? "").trim();
    const scopedSession = scopedProject ? (params.activeDaysSession ?? params.sessionId ?? "").trim() : "";
    if (scopedProject) {
      const projectFilter = resolveProjectKeyFilter(database, scopedProject);
      if (!projectFilter.found) {
        activeDaysWhere.push("1 = 0");
      } else {
        activeDaysWhere.push("f.project_key = ?");
        activeDaysParams.push(projectFilter.key);
      }
    }
    if (scopedSession) {
      if (scopedSession.includes("#")) {
        const paths = database.prepare("SELECT path, session_id FROM indexed_files").all() as Array<{
          path?: unknown;
          session_id?: unknown;
        }>;
        const matching = paths
          .filter((r) => sessionKeyForPath(String(r.session_id ?? ""), String(r.path ?? "")) === scopedSession)
          .map((r) => String(r.path ?? ""));
        if (matching.length === 0) activeDaysWhere.push("1 = 0");
        else {
          activeDaysWhere.push(`f.path IN (${matching.map(() => "?").join(",")})`);
          activeDaysParams.push(...matching);
        }
      } else {
        activeDaysWhere.push("f.session_id = ?");
        activeDaysParams.push(scopedSession);
      }
    }
    const activeDaysSql = `
      SELECT DISTINCT b.day AS day
      FROM usage_buckets b
      JOIN indexed_files f ON f.path = b.file_path
      ${activeDaysWhere.length ? `WHERE ${activeDaysWhere.join(" AND ")}` : ""}
      ORDER BY b.day
    `;
    const activeDaysRows = database.prepare(activeDaysSql).all(...activeDaysParams) as Array<{ day?: unknown }>;
    const activeDays = activeDaysRows.map((r) => String(r.day ?? "")).filter((d) => ISO_DAY_RE.test(d));

    const countRow = database.prepare("SELECT COUNT(*) AS cnt FROM indexed_files").get() as { cnt?: number } | undefined;
    const filesIndexed = Number(countRow?.cnt ?? 0) || 0;

    const payload = emptyUsagePayload(period, from, to, nowMs);
    payload.active_days = activeDays;
    payload.db_stats = { files_indexed: filesIndexed, files_updated: 0, sync_ms: 0 };

    let totalTurns = 0;
    let totalInput = 0;
    let totalOutput = 0;
    let totalCacheRead = 0;
    let totalCacheWrite = 0;
    let totalReasoning = 0;
    let totalTokens = 0;
    let totalCost = 0;
    const globalModels = new Map<string, Record<string, number | string>>();
    const globalKinds = new Map<string, Record<string, number | string>>();
    const projects = new Map<string, any>();

    const addModel = (map: Map<string, Record<string, number | string>>, provider: string, model: string, r: UsageEventRow) => {
      const key = `${provider}\u0000${model}`;
      let acc = map.get(key);
      if (!acc) {
        acc = {
          provider,
          model,
          turns: 0,
          input_tokens: 0,
          output_tokens: 0,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          reasoning_tokens: 0,
          total_tokens: 0,
          cost_usd: 0,
        };
        map.set(key, acc);
      }
      for (const k of [
        "turns",
        "input_tokens",
        "output_tokens",
        "cache_read_tokens",
        "cache_write_tokens",
        "reasoning_tokens",
        "total_tokens",
        "cost_usd",
      ]) {
        (acc as any)[k] = (Number((acc as any)[k]) || 0) + (Number((r as any)[k]) || 0);
      }
    };
    const addKind = (map: Map<string, Record<string, number | string>>, kind: string, r: UsageEventRow) => {
      let acc = map.get(kind);
      if (!acc) {
        acc = {
          kind,
          turns: 0,
          input_tokens: 0,
          output_tokens: 0,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          reasoning_tokens: 0,
          total_tokens: 0,
          cost_usd: 0,
        };
        map.set(kind, acc);
      }
      for (const k of [
        "turns",
        "input_tokens",
        "output_tokens",
        "cache_read_tokens",
        "cache_write_tokens",
        "reasoning_tokens",
        "total_tokens",
        "cost_usd",
      ]) {
        (acc as any)[k] = (Number((acc as any)[k]) || 0) + (Number((r as any)[k]) || 0);
      }
    };

    for (const row of rows) {
      const turns = Number(row.turns) || 0;
      const input = Number(row.input_tokens) || 0;
      const output = Number(row.output_tokens) || 0;
      const cacheRead = Number(row.cache_read_tokens) || 0;
      const cacheWrite = Number(row.cache_write_tokens) || 0;
      const reasoning = Number(row.reasoning_tokens) || 0;
      const tokens = Number(row.total_tokens) || 0;
      const cost = Number(row.cost_usd) || 0;
      const provider = String(row.provider ?? "unknown");
      const model = String(row.model ?? "unknown");
      const kind = String(row.kind ?? "assistant").trim() || "assistant";
      const projectKey = String(row.project_key ?? "unknown");
      const projectName = String(row.project_name ?? projectKey);
      const sessionId = String(row.session_id ?? "");
      const filePath = String(row.file_path ?? "");
      const sessionCwd = String(row.session_cwd ?? "");
      const sessionName = String(row.session_name ?? "");
      const firstTs = String(row.first_ts ?? "");
      const lastTs = String(row.last_ts ?? "");
      const isPeer = Boolean(Number(row.is_peer ?? 0));
      const parentSessionId = String(row.parent_session_id ?? "");
      const machine = String(row.machine ?? "");
      const remote = Boolean(Number(row.remote ?? 0));

      totalTurns += turns;
      totalInput += input;
      totalOutput += output;
      totalCacheRead += cacheRead;
      totalCacheWrite += cacheWrite;
      totalReasoning += reasoning;
      totalTokens += tokens;
      totalCost += cost;
      addModel(globalModels, provider, model, row);
      addKind(globalKinds, kind, row);

      let proj = projects.get(projectKey);
      if (!proj) {
        proj = {
          project_key: projectKey,
          project_name: projectName,
          turns: 0,
          input_tokens: 0,
          output_tokens: 0,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          reasoning_tokens: 0,
          total_tokens: 0,
          cost_usd: 0,
          last_ts: "",
          models: new Map(),
          kinds: new Map(),
          sessions: new Map(),
        };
        projects.set(projectKey, proj);
      }
      proj.turns += turns;
      proj.input_tokens += input;
      proj.output_tokens += output;
      proj.cache_read_tokens += cacheRead;
      proj.cache_write_tokens += cacheWrite;
      proj.reasoning_tokens += reasoning;
      proj.total_tokens += tokens;
      proj.cost_usd += cost;
      if (lastTs && (!proj.last_ts || lastTs > proj.last_ts)) proj.last_ts = lastTs;
      addModel(proj.models, provider, model, row);
      addKind(proj.kinds, kind, row);

      let sess = proj.sessions.get(filePath);
      if (!sess) {
        sess = {
          session_id: sessionId,
          session_name: sessionName,
          session_cwd: sessionCwd,
          first_ts: firstTs,
          last_ts: lastTs,
          is_peer: isPeer,
          parent_session_id: parentSessionId,
          parent_project: String(row.parent_project ?? ""),
          machine,
          remote,
          turns: 0,
          input_tokens: 0,
          output_tokens: 0,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          reasoning_tokens: 0,
          total_tokens: 0,
          cost_usd: 0,
          models: new Map(),
          kinds: new Map(),
        };
        proj.sessions.set(filePath, sess);
      }
      sess.turns += turns;
      sess.input_tokens += input;
      sess.output_tokens += output;
      sess.cache_read_tokens += cacheRead;
      sess.cache_write_tokens += cacheWrite;
      sess.reasoning_tokens += reasoning;
      sess.total_tokens += tokens;
      sess.cost_usd += cost;
      if (lastTs && (!sess.last_ts || lastTs > sess.last_ts)) sess.last_ts = lastTs;
      addModel(sess.models, provider, model, row);
      addKind(sess.kinds, kind, row);
    }

    const roundCost = (n: number) => Math.round(n * 1e6) / 1e6;
    const cacheHit = (input: number, cr: number, cw: number) => {
      const denom = input + cr + cw;
      return denom > 0 ? Math.round((1000 * cr) / denom) / 10 : 0;
    };

    const cacheRows = database
      .prepare(
        `
        SELECT b.file_path AS file_path, b.cache_result AS result, COUNT(*) AS turns,
          TOTAL(b.input_tokens + b.cache_write_tokens) AS uncached
        FROM usage_events b
        JOIN indexed_files f ON f.path = b.file_path
        ${whereSql ? `${whereSql} AND` : "WHERE"} b.cache_result <> ''
        GROUP BY b.file_path, b.cache_result
        `,
      )
      .all(...sqlParams) as unknown as CacheResultRow[];
    const cacheRowsByFile = new Map<string, CacheResultRow[]>();
    for (const row of cacheRows) {
      const rows = cacheRowsByFile.get(row.file_path);
      if (rows) rows.push(row);
      else cacheRowsByFile.set(row.file_path, [row]);
    }

    const projectsOut: Array<Record<string, unknown>> = [];
    let totalSessions = 0;
    for (const proj of projects.values()) {
      const sessionsOut: Array<Record<string, unknown>> = [];
      for (const [filePath, sess] of proj.sessions.entries()) {
        const sCost = roundCost(sess.cost_usd);
        const sKey = sessionKeyForPath(sess.session_id, filePath);
        const sessionCwd = ctx.remoteCaller ? redactPathForRemote(sess.session_cwd) : sess.session_cwd;
        sessionsOut.push({
          session_key: sKey,
          session_id: sess.session_id,
          session_name: sess.session_name,
          session_cwd: sessionCwd,
          first_ts: sess.first_ts,
          last_ts: sess.last_ts,
          is_peer: sess.is_peer,
          parent_session_id: sess.parent_session_id,
          parent_project: sess.parent_project,
          machine: sess.machine || null,
          remote: sess.remote,
          turns: sess.turns,
          cost_usd: sCost,
          total_tokens: sess.total_tokens,
          input_tokens: sess.input_tokens,
          output_tokens: sess.output_tokens,
          cache_read_tokens: sess.cache_read_tokens,
          cache_write_tokens: sess.cache_write_tokens,
          reasoning_tokens: sess.reasoning_tokens,
          cache_hit_pct: cacheHit(sess.input_tokens, sess.cache_read_tokens, sess.cache_write_tokens),
          cache_misses: summarizeCacheResults(cacheRowsByFile.get(filePath) ?? []),
          models: finalizeModels(sess.models, sCost, sess.total_tokens),
          kinds: finalizeKinds(sess.kinds, sCost, sess.total_tokens),
        });
      }
      sessionsOut.sort(
        (a, b) =>
          (Number(b.cost_usd) || 0) - (Number(a.cost_usd) || 0) ||
          (Number(b.total_tokens) || 0) - (Number(a.total_tokens) || 0) ||
          String(b.last_ts).localeCompare(String(a.last_ts)),
      );
      totalSessions += sessionsOut.length;
      const pCost = roundCost(proj.cost_usd);
      const projectKey = ctx.remoteCaller
        ? redactUsageProjectKeyForRemote(proj.project_key)
        : proj.project_key;
      projectsOut.push({
        project_key: projectKey,
        project_name: proj.project_name,
        cost_usd: pCost,
        total_tokens: proj.total_tokens,
        input_tokens: proj.input_tokens,
        output_tokens: proj.output_tokens,
        cache_read_tokens: proj.cache_read_tokens,
        cache_write_tokens: proj.cache_write_tokens,
        reasoning_tokens: proj.reasoning_tokens,
        cache_hit_pct: cacheHit(proj.input_tokens, proj.cache_read_tokens, proj.cache_write_tokens),
        cache_misses: summarizeCacheResults([...proj.sessions.keys()].flatMap((filePath) => cacheRowsByFile.get(filePath) ?? [])),
        turns: proj.turns,
        sessions_count: sessionsOut.length,
        last_ts: proj.last_ts,
        models: finalizeModels(proj.models, pCost, proj.total_tokens),
        kinds: finalizeKinds(proj.kinds, pCost, proj.total_tokens),
        sessions: sessionsOut,
      });
    }
    projectsOut.sort(
      (a, b) =>
        (Number(b.cost_usd) || 0) - (Number(a.cost_usd) || 0) ||
        (Number(b.total_tokens) || 0) - (Number(a.total_tokens) || 0) ||
        String(a.project_name).localeCompare(String(b.project_name)),
    );

    const totalCostRounded = roundCost(totalCost);
    payload.totals = {
      cost_usd: totalCostRounded,
      input_tokens: totalInput,
      output_tokens: totalOutput,
      cache_read_tokens: totalCacheRead,
      cache_write_tokens: totalCacheWrite,
      reasoning_tokens: totalReasoning,
      total_tokens: totalTokens,
      cache_hit_pct: cacheHit(totalInput, totalCacheRead, totalCacheWrite),
      turns: totalTurns,
      sessions: totalSessions,
      projects: projectsOut.length,
    };
    payload.cache_misses = summarizeCacheResults(cacheRows);
    payload.models = finalizeModels(globalModels, totalCostRounded, totalTokens);
    payload.kinds = finalizeKinds(globalKinds, totalCostRounded, totalTokens);
    payload.projects = projectsOut;
    return payload as unknown as Record<string, unknown>;
  }

  function ingestRecords(
    records: readonly UsageRecordInput[],
    attribution: UsageRecordAttribution,
  ): { inserted: number; duplicates: number; acceptedEntryIds: string[] } {
    const sessionId = cleanString(attribution.sessionId, 512);
    if (!sessionId) return { inserted: 0, duplicates: 0, acceptedEntryIds: [] };
    const nowMs = now();
    const normalized: NormalizedUsageRecord[] = [];
    for (const raw of records) {
      const rec = normalizeRecord(raw, { ...attribution, sessionId }, nowMs);
      if (rec) normalized.push(rec);
    }
    if (normalized.length === 0) return { inserted: 0, duplicates: 0, acceptedEntryIds: [] };

    const database = getDb();
    const machine = cleanString(attribution.machine ?? "", 256);
    const remote = attribution.remote === true ? 1 : 0;
    const acceptedEntryIds = normalized.map((rec) => rec.entryId);
    let inserted = 0;
    let duplicates = 0;
    let historicalSkipped = 0;
    let copiedSkipped = 0;

    database.exec("BEGIN IMMEDIATE");
    try {
      const insertEvent = database.prepare(`
        INSERT OR IGNORE INTO usage_events (
          session_id, entry_id, file_path, ts, day, provider, model, kind,
          input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
          reasoning_tokens, total_tokens, cost_usd, cwd, project, session_name,
          is_peer, parent_session_id, machine, remote, created_at, cache_result
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      // `/fork` and `/clone` copy the entries of a session, with their ids and times, into a new session.
      const selectCopied = database.prepare(`
        SELECT 1 FROM usage_events
        WHERE entry_id = ? AND ts = ? AND provider = ? AND model = ? AND kind = ? AND total_tokens = ? AND session_id <> ?
        LIMIT 1
      `);
      const selectState = database.prepare(
        "SELECT file_path, legacy_cutoff_ms FROM usage_session_state WHERE session_id = ?",
      );
      const insertState = database.prepare(
        "INSERT INTO usage_session_state (session_id, file_path, legacy_cutoff_ms, created_at) VALUES (?, ?, ?, ?)",
      );
      const selectSessionFiles = database.prepare(
        "SELECT path, last_ts FROM indexed_files WHERE session_id = ? ORDER BY last_ts DESC",
      );
      const upsertFile = database.prepare(`
        INSERT INTO indexed_files (
          path, inode, mtime_ns, size, byte_offset, prefix_hash,
          project_key, project_name, session_id, session_cwd, session_name,
          first_ts, last_ts, source_kind, is_peer, parent_session_id, machine, remote
        ) VALUES (?, 0, 0, 0, 0, '', ?, ?, ?, ?, ?, ?, ?, 'ws-hub', ?, ?, ?, ?)
        ON CONFLICT(path) DO UPDATE SET
          project_key = excluded.project_key,
          project_name = excluded.project_name,
          session_id = excluded.session_id,
          session_cwd = excluded.session_cwd,
          session_name = CASE WHEN excluded.session_name <> '' THEN excluded.session_name ELSE indexed_files.session_name END,
          first_ts = CASE
            WHEN indexed_files.first_ts = '' THEN excluded.first_ts
            WHEN excluded.first_ts = '' THEN indexed_files.first_ts
            ELSE MIN(indexed_files.first_ts, excluded.first_ts)
          END,
          last_ts = MAX(indexed_files.last_ts, excluded.last_ts),
          is_peer = MAX(indexed_files.is_peer, excluded.is_peer),
          parent_session_id = CASE WHEN excluded.parent_session_id <> '' THEN excluded.parent_session_id ELSE indexed_files.parent_session_id END,
          machine = CASE WHEN excluded.machine <> '' THEN excluded.machine ELSE indexed_files.machine END,
          remote = MAX(indexed_files.remote, excluded.remote)
      `);
      const upsertBucket = database.prepare(`
        INSERT INTO usage_buckets (
          file_path, day, provider, model, kind, turns,
          input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
          reasoning_tokens, total_tokens, cost_usd
        ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(file_path, day, provider, model, kind) DO UPDATE SET
          turns = turns + 1,
          input_tokens = input_tokens + excluded.input_tokens,
          output_tokens = output_tokens + excluded.output_tokens,
          cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
          cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens,
          reasoning_tokens = reasoning_tokens + excluded.reasoning_tokens,
          total_tokens = total_tokens + excluded.total_tokens,
          cost_usd = cost_usd + excluded.cost_usd
      `);

      const stateCache = new Map<string, { filePath: string; cutoffMs: number }>();
      const ensureSessionState = (sid: string): { filePath: string; cutoffMs: number } => {
        const cached = stateCache.get(sid);
        if (cached) return cached;
        const existing = selectState.get(sid) as { file_path?: unknown; legacy_cutoff_ms?: unknown } | undefined;
        if (existing?.file_path) {
          const state = {
            filePath: String(existing.file_path),
            cutoffMs: Number(existing.legacy_cutoff_ms ?? 0) || 0,
          };
          stateCache.set(sid, state);
          return state;
        }
        const rows = selectSessionFiles.all(sid) as Array<{ path?: unknown; last_ts?: unknown }>;
        const legacyRows = rows.filter((row) => !String(row.path ?? "").startsWith(USAGE_SESSION_PATH_PREFIX));
        let filePath = sessionFilePath(sid);
        let cutoffMs = 0;
        if (legacyRows.length > 0) {
          filePath = String(legacyRows[0].path ?? filePath);
          for (const row of legacyRows) {
            const parsed = Date.parse(String(row.last_ts ?? ""));
            if (Number.isFinite(parsed) && parsed > cutoffMs) cutoffMs = parsed;
          }
        } else if (rows.length > 0) {
          filePath = String(rows[0].path ?? filePath);
        }
        insertState.run(sid, filePath, cutoffMs, new Date(nowMs).toISOString());
        const state = { filePath, cutoffMs };
        stateCache.set(sid, state);
        return state;
      };

      for (const rec of normalized) {
        const state = ensureSessionState(rec.sessionId);
        const filePath = state.filePath;
        const { projectKey, projectName } = normalizeProject(rec.cwd, rec.project);
        const recordMs = Date.parse(rec.ts);
        // The legacy Python scanner already aggregated these turns.
        const historical = state.cutoffMs > 0 && Number.isFinite(recordMs) && recordMs <= state.cutoffMs;
        const copied = selectCopied.get(
          rec.entryId, rec.ts, rec.provider, rec.model, rec.kind, rec.totalTokens, rec.sessionId,
        ) !== undefined;
        const result = insertEvent.run(
          rec.sessionId,
          rec.entryId,
          filePath,
          rec.ts,
          rec.day,
          rec.provider,
          rec.model,
          rec.kind,
          rec.inputTokens,
          rec.outputTokens,
          rec.cacheReadTokens,
          rec.cacheWriteTokens,
          rec.reasoningTokens,
          rec.totalTokens,
          rec.costUsd,
          rec.cwd,
          rec.project,
          rec.sessionName,
          rec.isPeer ? 1 : 0,
          rec.parentSessionId,
          machine,
          remote,
          new Date(nowMs).toISOString(),
          historical || copied ? "" : rec.cacheResult ?? "",
        );
        if (Number(result.changes) === 0) {
          duplicates++;
          continue;
        }
        if (historical) {
          // Keep the idempotency ledger row, but never count the turn a second time.
          historicalSkipped++;
          continue;
        }
        if (copied) {
          copiedSkipped++;
          continue;
        }
        inserted++;
        upsertFile.run(
          filePath,
          projectKey,
          projectName,
          rec.sessionId,
          rec.cwd,
          rec.sessionName,
          rec.ts,
          rec.ts,
          rec.isPeer ? 1 : 0,
          rec.parentSessionId,
          machine,
          remote,
        );
        upsertBucket.run(
          filePath,
          rec.day,
          rec.provider,
          rec.model,
          rec.kind,
          rec.inputTokens,
          rec.outputTokens,
          rec.cacheReadTokens,
          rec.cacheWriteTokens,
          rec.reasoningTokens,
          rec.totalTokens,
          rec.costUsd,
        );
      }
      // Also when a reconnected session sends only turns that are known already.
      if (machine) {
        const updateMachine = database.prepare("UPDATE indexed_files SET machine = ?, remote = ? WHERE path = ?");
        for (const { filePath } of stateCache.values()) updateMachine.run(machine, remote, filePath);
      }
      database.exec("COMMIT");
      chmodDbFiles(dbPath);
    } catch (err) {
      try {
        database.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
      log.error("usage_ingest_failed", { error: err instanceof Error ? err.message : String(err) });
      throw err;
    }

    log.debug("usage_ingest_complete", {
      sessionId,
      inserted,
      duplicates,
      historicalSkipped,
      copiedSkipped,
      total: normalized.length,
    });
    return { inserted, duplicates, acceptedEntryIds };
  }

  function attributionFromContext(ctx: WsHubEventContext, payload: unknown): UsageRecordAttribution | null {
    if (ctx.callerRole !== "peer" || !ctx.callerSessionId) return null;
    const obj = safeJsonParse(payload);
    // A container only knows its own name as the machine. The hub wrote into its token which machine started it.
    const origin = ctx.remote === true ? undefined : ctx.token?.originMachine;
    return {
      sessionId: ctx.callerSessionId,
      cwd: cleanString(obj?.cwd ?? ctx.cwd, 4096),
      project: cleanString(obj?.project ?? ctx.project, 1024),
      sessionName: cleanString(obj?.sessionName ?? ctx.sessionName, 512),
      peerName: ctx.isPeer === true ? ctx.sessionName : undefined,
      isPeer: obj?.isPeer === true || ctx.isPeer === true,
      parentSessionId: cleanString(obj?.parentSessionId ?? ctx.parentSessionId, 512),
      machine: origin ?? (typeof ctx.machine === "string" ? ctx.machine : null),
      remote: ctx.remote === true || Boolean(origin),
    };
  }

  return {
    domain: "usage",
    dbPath,

    onEvent(ctx: WsHubEventContext, ev) {
      // Usage events are private to the hub and must never be re-broadcast.
      // Always return true for recognized events, even on validation/write
      // failure, so the hub cannot fall through to broadcastEvent.
      if (ev.event !== "usage.record" && ev.event !== "usage.sync_batch") return true;
      try {
        const attribution = attributionFromContext(ctx, ev.payload);
        if (!attribution) return true;
        const payloadObj = safeJsonParse(ev.payload);
        let result: { acceptedEntryIds: string[] } = { acceptedEntryIds: [] };
        if (ev.event === "usage.record") {
          const record = safeJsonParse(payloadObj?.record) ?? payloadObj;
          if (record) result = ingestRecords([record as unknown as UsageRecordInput], attribution);
        } else {
          const rawRecords = Array.isArray(payloadObj?.records)
            ? payloadObj!.records
            : Array.isArray(payloadObj?.events)
              ? payloadObj!.events
              : Array.isArray(ev.payload)
                ? (ev.payload as unknown[])
                : [];
          const bounded = rawRecords.slice(0, MAX_BATCH_RECORDS);
          result = ingestRecords(bounded as UsageRecordInput[], attribution);
        }
        if (result.acceptedEntryIds.length > 0) {
          try {
            opts.sendAck?.(attribution.sessionId, result.acceptedEntryIds);
          } catch (err) {
            log.warn("usage_ack_send_failed", {
              sessionId: attribution.sessionId,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      } catch (err) {
        log.error("usage_event_failed", {
          event: ev.event,
          sessionId: ctx.callerSessionId ?? null,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return true;
    },

    onHttpRoute(url: URL, req, res, ctx: WsHubHttpContext) {
      if (url.pathname !== "/api/usage") return false;
      if ((req.method || "GET").toUpperCase() !== "GET") {
        const body = JSON.stringify({ error: "Method not allowed" });
        res.writeHead(405, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Length": Buffer.byteLength(body),
          Allow: "GET",
        });
        res.end(body);
        return true;
      }
      const result = queryUsage(
        {
          period: url.searchParams.get("period") ?? url.searchParams.get("range"),
          from: url.searchParams.get("from"),
          to: url.searchParams.get("to"),
          days: url.searchParams.get("days"),
          project: url.searchParams.get("project"),
          model: url.searchParams.get("model"),
          sessionId: url.searchParams.get("session_id") ?? url.searchParams.get("session"),
          activeDaysProject: url.searchParams.get("active_days_project"),
          activeDaysSession: url.searchParams.get("active_days_session"),
        },
        { remoteCaller: ctx.remoteCaller },
      );
      const err = (result as any).__error;
      const status = err ? Number(err.status) || 400 : 200;
      const bodyObj = err ? { error: err.error } : result;
      const body = JSON.stringify(bodyObj);
      res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Length": Buffer.byteLength(body),
      });
      res.end(body);
      return true;
    },

    getStatusSnapshot() {
      return { dbPath: dbPath === ":memory:" ? ":memory:" : "configured" };
    },

    close() {
      if (db) {
        try {
          db.close();
        } catch {
          /* ignore */
        }
        db = null;
      }
    },

    queryUsage,
    ingestRecords,
  };
}
