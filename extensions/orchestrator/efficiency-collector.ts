/**
 * Zero-LLM ($0) efficiency metadata collector (issue #2066).
 *
 * Pure metadata hook on `tool_call` / `tool_result` (skipped in subagent children,
 * zero bash output rewriting, zero secrets or stdout stored) writing compact records
 * to `.pi/memory/efficiency-candidates.jsonl`.
 *
 * Dream (`extensions/orchestrator/dreaming.ts`) is the single synthesizer: it snapshots
 * the queue before starting and drains only the exact processed lines in `onComplete`
 * on success (preserving concurrent appends and preserving entries on worker error).
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { syncSleep } from "../shared/file-lock.js";
import { createLogger } from "../shared/logger.js";
import { detectMemorySecret } from "./memory-provenance.js";
import { withFileLock } from "./state-jsonl.js";
import { getProjectMemoryDir, resolveMainCheckoutRoot } from "./utils.js";

const log = createLogger("efficiency-collector");
const errMsg = (err: unknown): string => String((err as Error)?.message ?? err).slice(0, 200);

export const EFFICIENCY_CANDIDATES_FILE = "efficiency-candidates.jsonl";
export const EFFICIENCY_CANDIDATES_MAX_ENTRIES = 200;
export const LARGE_OUTPUT_THRESHOLD_BYTES = 15_000;
export const SLOW_TOOL_THRESHOLD_MS = 120_000;
export const REPEATED_COMMAND_RUN_MIN = 3;

const COMMAND_HEAD_MAX_CHARS = 120;
const RTK_SUMMARY_MAX_CHARS = 180;
const RTK_EXEC_TIMEOUT_MS = 3_000;
const RTK_MAX_ITEMS = 5;
const LOCK_RETRY_ATTEMPTS = 5;
const LOCK_BACKOFF_MS = 25;
const MAX_INFLIGHT_CALLS = 500;
const MAX_SESSION_COMMAND_TRACK = 500;

export type EfficiencyCandidate =
  | {
      kind: "large_output";
      tool: string;
      commandHead: string;
      bytes: number;
      lines: number;
      truncated: boolean;
      estimatedTokens: number;
      ts: string;
    }
  | {
      kind: "repeated_command";
      tool: string;
      commandHead: string;
      count: number;
      failures: number;
      ts: string;
    }
  | {
      kind: "slow_tool";
      tool: string;
      commandHead: string;
      durationMs: number;
      ts: string;
    }
  | {
      kind: "rtk_telemetry";
      tool: "rtk";
      commandHead: string;
      summary: string;
      count?: number;
      failures?: number;
      ts: string;
    };

export type RtkExecFn = (
  cmd: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
) => Promise<string | null>;

const TRUNCATION_MARKER_RE =
  /(?:\[output truncated:|\[Showing lines \d+-\d+ of \d+|50\s?KB limit|Full output saved to:|Output truncated to last)/i;

const PROMPT_INJECTION_TAG_RE =
  /<\/?(?:system|assistant|user|instructions?|prompt|untrusted[-_a-z0-9]*|project_memory|review-lessons|tool_call|tool_result|function_calls?|orchestrator_rules)\b[^>]*>/gi;

const INLINE_CREDENTIAL_URL_RE = /\b(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi;
const INLINE_BEARER_RE = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const INLINE_SECRET_FLAG_RE =
  /(--?(?:token|api[-_]?key|password|passwd|pwd|secret|auth|bearer|private[-_]?key)\s*(?:=|\s+))(?:"[^"]*"|'[^']*'|\S+)/gi;
const INLINE_ENV_ASSIGN_RE =
  /\b([A-Za-z_][A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASS(?:WORD)?|AUTH|CREDENTIAL|COOKIE|SIG)[A-Za-z0-9_]*=)(?:"[^"]*"|'[^']*'|\S+)/gi;

function cleanSingleLine(raw: string, maxChars: number): string {
  const cleaned = raw
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "")
    .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\x00-\x1f\x7f-\x9f]/g, "")
    .replace(PROMPT_INJECTION_TAG_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > maxChars ? cleaned.slice(0, maxChars).trimEnd() : cleaned;
}

/** Redact inline credentials/tokens and verify against the shared memory secret detector. */
export function redactCommandText(raw: string, fallback: string, maxChars = COMMAND_HEAD_MAX_CHARS): string {
  let redacted = raw
    .replace(INLINE_CREDENTIAL_URL_RE, "$1<redacted>@")
    .replace(INLINE_BEARER_RE, "$1 <redacted>")
    .replace(INLINE_SECRET_FLAG_RE, "$1<redacted>")
    .replace(INLINE_ENV_ASSIGN_RE, "$1<redacted>");
  redacted = cleanSingleLine(redacted, maxChars);
  if (!redacted) return fallback;
  if (detectMemorySecret(redacted).matched) {
    return fallback;
  }
  return redacted;
}

/** Detect Pi bash/tool output truncation markers (including bash's 50 KB cap). */
export function isTruncatedToolOutput(text: string): boolean {
  if (!text) return false;
  // Check head and tail windows where truncation banners appear.
  const head = text.slice(0, 600);
  const tail = text.length > 1200 ? text.slice(-800) : "";
  return TRUNCATION_MARKER_RE.test(head) || (tail.length > 0 && TRUNCATION_MARKER_RE.test(tail));
}

function extractResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      parts.push(block);
    } else if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
      const text = (block as { text?: unknown }).text;
      if (typeof text === "string") parts.push(text);
    }
  }
  return parts.join("\n");
}

function shortenPath(rawPath: string, cwd?: string): string {
  if (cwd && path.isAbsolute(rawPath)) {
    const rel = path.relative(cwd, rawPath);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      return rel;
    }
  }
  return rawPath;
}

/**
 * Extract a compact, secret-safe command/target head (e.g. `bash: npm test`, `read: src/app.ts`).
 * Never includes full stdout or secrets.
 */
export function extractCommandHead(toolName: string, input: unknown, cwd?: string): string {
  const tool = cleanSingleLine(toolName || "unknown", 40) || "unknown";
  if (!input || typeof input !== "object") return tool;
  const obj = input as Record<string, unknown>;

  if (tool === "bash" && typeof obj.command === "string") {
    // Strip leading lines/comments and keep only the first command segment before chains/pipes.
    const firstNonEmptyLine =
      obj.command
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l.length > 0 && !l.startsWith("#")) ?? "";
    const firstSegment = firstNonEmptyLine.split(/\s*(?:&&|\|\||;|\|)\s*/)[0] ?? firstNonEmptyLine;
    // Strip leading VAR=val assignments so `FOO=bar ./script.sh` groups with `./script.sh`.
    const withoutLeadingEnv = firstSegment.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)+/, "");
    // Keep executable + up to first 3 tokens for compact, stable grouping.
    const headTokens = (withoutLeadingEnv || firstSegment).trim().split(/\s+/).slice(0, 4).join(" ");
    const safe = redactCommandText(headTokens, "<redacted>", COMMAND_HEAD_MAX_CHARS - tool.length - 2);
    return `${tool}: ${safe}`;
  }

  if ((tool === "read" || tool === "write" || tool === "edit") && typeof obj.path === "string") {
    const short = shortenPath(obj.path.trim(), cwd);
    const safe = redactCommandText(short, "<redacted>", COMMAND_HEAD_MAX_CHARS - tool.length - 2);
    return `${tool}: ${safe}`;
  }

  if (typeof obj.url === "string") {
    try {
      const parsed = new URL(obj.url);
      const safe = redactCommandText(`${parsed.hostname}${parsed.pathname}`, "<redacted>", COMMAND_HEAD_MAX_CHARS - tool.length - 2);
      return `${tool}: ${safe}`;
    } catch {
      return tool;
    }
  }

  return tool;
}

function withEfficiencyQueueLock(file: string, fn: () => void): boolean {
  for (let attempt = 1; attempt <= LOCK_RETRY_ATTEMPTS; attempt++) {
    if (withFileLock(file, fn)) return true;
    if (attempt < LOCK_RETRY_ATTEMPTS) {
      syncSleep(LOCK_BACKOFF_MS * attempt);
    }
  }
  return false;
}

function writeQueueLinesAtomic(file: string, lines: readonly string[]): void {
  if (lines.length === 0) {
    try {
      fs.unlinkSync(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    }
    return;
  }
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, lines.join("\n") + "\n", { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore cleanup error */
    }
    throw err;
  }
}

/** Queue path (creates `.pi/memory/` if needed). */
export function efficiencyCandidateQueuePath(cwd: string): string {
  return path.join(getProjectMemoryDir(cwd), EFFICIENCY_CANDIDATES_FILE);
}

/** Queue path without creating `.pi/memory/` (for read-only probes, snapshots, and drains). */
export function efficiencyCandidateQueuePathReadOnly(cwd: string): string {
  return path.join(resolveMainCheckoutRoot(cwd), ".pi", "memory", EFFICIENCY_CANDIDATES_FILE);
}

/**
 * Append a compact efficiency candidate to `.pi/memory/efficiency-candidates.jsonl`
 * under the shared queue lock, enforcing the 200-entry ring buffer. Fail-soft: never throws.
 */
export function appendEfficiencyCandidate(cwd: string, candidate: EfficiencyCandidate): boolean {
  try {
    const safeHead = redactCommandText(candidate.commandHead, `${candidate.tool}: <redacted>`);
    const record: EfficiencyCandidate =
      candidate.kind === "rtk_telemetry"
        ? {
            ...candidate,
            commandHead: safeHead,
            summary: redactCommandText(candidate.summary, "<redacted>", RTK_SUMMARY_MAX_CHARS),
          }
        : {
            ...candidate,
            commandHead: safeHead,
          };

    const file = efficiencyCandidateQueuePath(cwd);
    let writeError: unknown = null;
    const locked = withEfficiencyQueueLock(file, () => {
      try {
        const rawExisting = fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : "";
        const existingLines = rawExisting ? rawExisting.split("\n").filter((l) => l.trim().length > 0) : [];
        const serialized = JSON.stringify(record);
        const prefix = rawExisting.length > 0 && !rawExisting.endsWith("\n") ? "\n" : "";
        fs.appendFileSync(file, `${prefix}${serialized}\n`, { mode: 0o600 });
        const nextLines = [...existingLines, serialized];
        if (nextLines.length > EFFICIENCY_CANDIDATES_MAX_ENTRIES) {
          writeQueueLinesAtomic(file, nextLines.slice(-EFFICIENCY_CANDIDATES_MAX_ENTRIES));
        }
      } catch (err) {
        writeError = err;
      }
    });
    if (!locked) {
      log.warn("efficiency_candidate_lock_failed", { attempts: LOCK_RETRY_ATTEMPTS });
      return false;
    }
    if (writeError !== null) throw writeError;
    log.debug("efficiency_candidate_appended", { kind: record.kind, tool: record.tool });
    return true;
  } catch (err) {
    log.warn("efficiency_candidate_append_failed", { reason: errMsg(err) });
    return false;
  }
}

/** Snapshot raw non-empty JSONL lines currently queued before a Dream run starts. */
export function snapshotEfficiencyQueueLines(cwd: string): string[] {
  try {
    const file = efficiencyCandidateQueuePathReadOnly(cwd);
    if (!fs.existsSync(file)) return [];
    let snapshot: string[] = [];
    const locked = withEfficiencyQueueLock(file, () => {
      if (!fs.existsSync(file)) return;
      snapshot = fs.readFileSync(file, "utf-8").split("\n").filter((l) => l.trim().length > 0);
    });
    if (!locked) {
      snapshot = fs.readFileSync(file, "utf-8").split("\n").filter((l) => l.trim().length > 0);
    }
    return snapshot;
  } catch (err) {
    log.debug("efficiency_candidate_snapshot_failed", { reason: errMsg(err) });
    return [];
  }
}

/**
 * Drain processed efficiency-candidate lines under the shared queue lock after Dream
 * succeeds, preserving every entry appended concurrently during the Dream run.
 */
export function drainEfficiencyCandidates(cwd: string, processedLines: readonly string[]): number {
  if (processedLines.length === 0) return 0;
  try {
    const file = efficiencyCandidateQueuePathReadOnly(cwd);
    if (!fs.existsSync(file)) return 0;
    let drained = 0;
    const locked = withEfficiencyQueueLock(file, () => {
      if (!fs.existsSync(file)) return;
      const current = fs.readFileSync(file, "utf-8").split("\n").filter((l) => l.trim().length > 0);
      if (current.length === 0) return;
      const toDrop = new Map<string, number>();
      for (const line of processedLines) {
        toDrop.set(line, (toDrop.get(line) ?? 0) + 1);
      }
      const remaining: string[] = [];
      for (const line of current) {
        const count = toDrop.get(line) ?? 0;
        if (count > 0) {
          toDrop.set(line, count - 1);
          drained += 1;
        } else {
          remaining.push(line);
        }
      }
      const bounded = remaining.slice(-EFFICIENCY_CANDIDATES_MAX_ENTRIES);
      if (drained > 0 || bounded.length !== current.length) {
        writeQueueLinesAtomic(file, bounded);
      }
    });
    if (!locked) {
      log.warn("efficiency_candidate_drain_lock_failed", { attempts: LOCK_RETRY_ATTEMPTS });
      return 0;
    }
    if (drained > 0) {
      log.info("efficiency_candidates_drained", { drained });
    }
    return drained;
  } catch (err) {
    log.warn("efficiency_candidate_drain_failed", { reason: errMsg(err) });
    return 0;
  }
}

/** Fast read-only probe for pending efficiency candidates (used by Dream idle pre-gate). */
export function hasPendingEfficiencyCandidates(cwd: string): boolean {
  try {
    const file = efficiencyCandidateQueuePathReadOnly(cwd);
    if (!fs.existsSync(file)) return false;
    const st = fs.statSync(file);
    if (!st.isFile() || st.size <= 0) return false;
    const content = fs.readFileSync(file, "utf-8");
    return content.split("\n").some((l) => l.trim().length > 0);
  } catch {
    return false;
  }
}

function defaultRtkExec(cmd: string, args: string[], cwd: string, timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { cwd, encoding: "utf-8", timeout: timeoutMs, maxBuffer: 256 * 1024 },
      (err, stdout) => {
        if (err) {
          resolve(null);
          return;
        }
        resolve(typeof stdout === "string" ? stdout : null);
      },
    );
  });
}

function parseRtkGainJson(raw: string): Array<{ commandHead: string; summary: string; count?: number }> {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const items: Array<{ commandHead: string; summary: string; count?: number }> = [];

    const byCmd = parsed.by_command ?? parsed.commands ?? parsed.missed ?? parsed.top_commands;
    if (Array.isArray(byCmd)) {
      for (const entry of byCmd) {
        if (!entry || typeof entry !== "object") continue;
        const row = entry as Record<string, unknown>;
        const cmd = String(row.command ?? row.cmd ?? row.name ?? "").trim();
        if (!cmd) continue;
        const savedPct = typeof row.saved_pct === "number" ? row.saved_pct : typeof row.savings_pct === "number" ? row.savings_pct : undefined;
        const inputTokens = typeof row.input_tokens === "number" ? row.input_tokens : typeof row.raw_tokens === "number" ? row.raw_tokens : undefined;
        const count = typeof row.count === "number" ? row.count : typeof row.runs === "number" ? row.runs : undefined;
        // Surface low-savings or high-raw-token commands as optimization opportunities.
        const isHighRaw = inputTokens !== undefined && inputTokens >= 4000;
        const isLowSavings = savedPct !== undefined && savedPct < 20;
        if (!isHighRaw && !isLowSavings) continue;
        const parts = [`rtk gain: ${cmd}`];
        if (count !== undefined) parts.push(`${count}x`);
        if (inputTokens !== undefined) parts.push(`raw_tokens=${inputTokens}`);
        if (savedPct !== undefined) parts.push(`saved=${Math.round(savedPct)}%`);
        items.push({
          commandHead: `rtk: ${cmd}`,
          summary: parts.join(", "),
          ...(count !== undefined ? { count } : {}),
        });
        if (items.length >= RTK_MAX_ITEMS) break;
      }
    }
    return items;
  } catch {
    return [];
  }
}

function parseRtkFailuresText(raw: string): Array<{ commandHead: string; summary: string; failures?: number }> {
  if (/\bno\s+(?:parse\s+)?failures\b/i.test(raw)) return [];
  const items: Array<{ commandHead: string; summary: string; failures?: number }> = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // Skip table headers/dividers/empty status lines and English prose hints
    if (/^(?:[-=─│┌┐└┘├┤┬┴┼]+|command\b|no\s+(?:parse\s+)?failures|this\s+means\b|total\b|rtk\b)/i.test(trimmed)) continue;
    const countMatch = trimmed.match(/(\d+)\s*(?:x|failures?|failed|errors?)/i);
    const hasColumns = /\s{2,}|\t|\|/.test(trimmed);
    if (!countMatch && !hasColumns) continue;
    const failures = countMatch ? Number(countMatch[1]) : undefined;
    const cmdPart = trimmed.split(/\s{2,}|\t|\|/)[0]?.trim() || trimmed.slice(0, 60);
    if (!cmdPart) continue;
    items.push({
      commandHead: `rtk-failure: ${cmdPart}`,
      summary: `rtk failure: ${trimmed}`,
      ...(failures !== undefined && Number.isFinite(failures) ? { failures } : {}),
    });
    if (items.length >= RTK_MAX_ITEMS) break;
  }
  return items;
}

/**
 * Best-effort `$0` async/bounded snapshot of `rtk` project telemetry (`rtk gain --project --format json`
 * and `rtk gain --failures`). Appends top missed/failing command summaries to `efficiency-candidates.jsonl`.
 * Never throws or blocks if `rtk` is absent or exits non-zero.
 */
export async function collectRtkTelemetrySnapshot(
  cwd: string,
  opts?: { execFn?: RtkExecFn; timeoutMs?: number; now?: () => string },
): Promise<number> {
  const run = opts?.execFn ?? defaultRtkExec;
  const timeoutMs = opts?.timeoutMs ?? RTK_EXEC_TIMEOUT_MS;
  const ts = opts?.now ? opts.now() : new Date().toISOString();

  try {
    const [gainRaw, failuresRaw] = await Promise.all([
      run("rtk", ["gain", "--project", "--format", "json"], cwd, timeoutMs),
      run("rtk", ["gain", "--failures"], cwd, timeoutMs),
    ]);

    let appended = 0;
    if (gainRaw) {
      for (const item of parseRtkGainJson(gainRaw)) {
        if (
          appendEfficiencyCandidate(cwd, {
            kind: "rtk_telemetry",
            tool: "rtk",
            commandHead: item.commandHead,
            summary: item.summary,
            ...(item.count !== undefined ? { count: item.count } : {}),
            ts,
          })
        ) {
          appended += 1;
        }
      }
    }
    if (failuresRaw) {
      for (const item of parseRtkFailuresText(failuresRaw)) {
        if (
          appendEfficiencyCandidate(cwd, {
            kind: "rtk_telemetry",
            tool: "rtk",
            commandHead: item.commandHead,
            summary: item.summary,
            ...(item.failures !== undefined ? { failures: item.failures } : {}),
            ts,
          })
        ) {
          appended += 1;
        }
      }
    }
    if (appended > 0) {
      log.info("rtk_telemetry_snapshot_collected", { cwd, appended });
    } else {
      log.debug("rtk_telemetry_snapshot_empty", { cwd, hasGain: Boolean(gainRaw), hasFailures: Boolean(failuresRaw) });
    }
    return appended;
  } catch (err) {
    log.debug("rtk_telemetry_snapshot_skipped", { reason: errMsg(err) });
    return 0;
  }
}

interface InflightToolCall {
  tool: string;
  commandHead: string;
  startedAtMs: number;
}

interface SessionCommandStats {
  count: number;
  failures: number;
  emitted: boolean;
}

/**
 * Register the `$0` efficiency metadata hooks on `tool_call` / `tool_result`.
 * Skipped inside subagent children (`PI_SUBAGENT_CHILD=1`). Never mutates tool outputs.
 */
export function registerEfficiencyCollector(
  pi: ExtensionAPI,
  opts?: { nowMs?: () => number },
): void {
  if (process.env.PI_SUBAGENT_CHILD === "1") {
    log.debug("efficiency_collector_skipped_subagent_child");
    return;
  }

  const nowMs = opts?.nowMs ?? (() => Date.now());
  const inflight = new Map<string, InflightToolCall>();
  const sessionStats = new Map<string, SessionCommandStats>();

  const resetSessionState = () => {
    inflight.clear();
    sessionStats.clear();
  };

  pi.on("session_start", () => resetSessionState());
  pi.on("session_tree", () => resetSessionState());

  pi.on("tool_call", (event: any, ctx: any) => {
    try {
      const callId = typeof event?.toolCallId === "string" ? event.toolCallId : "";
      if (!callId) return;
      if (inflight.size >= MAX_INFLIGHT_CALLS) {
        const oldestKey = inflight.keys().next().value;
        if (oldestKey !== undefined) inflight.delete(oldestKey);
      }
      const tool = typeof event?.toolName === "string" ? event.toolName : "unknown";
      const commandHead = extractCommandHead(tool, event?.input, ctx?.cwd);
      inflight.set(callId, { tool, commandHead, startedAtMs: nowMs() });
    } catch (err) {
      log.warn("efficiency_tool_call_hook_error", { reason: errMsg(err) });
    }
  });

  pi.on("tool_result", (event: any, ctx: any) => {
    try {
      const cwd = typeof ctx?.cwd === "string" && ctx.cwd ? ctx.cwd : process.cwd();
      const callId = typeof event?.toolCallId === "string" ? event.toolCallId : "";
      const tracked = callId ? inflight.get(callId) : undefined;
      if (callId) inflight.delete(callId);

      const tool =
        (typeof event?.toolName === "string" && event.toolName) ||
        tracked?.tool ||
        "unknown";
      const commandHead =
        tracked?.commandHead || extractCommandHead(tool, event?.input, cwd);
      const ts = new Date(nowMs()).toISOString();

      const text = extractResultText(event?.content);
      const bytes = Buffer.byteLength(text, "utf-8");
      const lines = text.length === 0 ? 0 : text.split("\n").length;
      const truncated = isTruncatedToolOutput(text);

      // 1. Oversized / truncated output
      if (bytes > LARGE_OUTPUT_THRESHOLD_BYTES || truncated) {
        appendEfficiencyCandidate(cwd, {
          kind: "large_output",
          tool,
          commandHead,
          bytes,
          lines,
          truncated,
          estimatedTokens: Math.ceil(bytes / 4),
          ts,
        });
      }

      // 2. Slow tool execution
      if (tracked) {
        const durationMs = nowMs() - tracked.startedAtMs;
        if (durationMs > SLOW_TOOL_THRESHOLD_MS) {
          appendEfficiencyCandidate(cwd, {
            kind: "slow_tool",
            tool,
            commandHead,
            durationMs,
            ts,
          });
        }
      }

      // 3. Repeated/flapping bash command in one session (>=3x, deduped once per command per session).
      // Restrict to concrete bash command heads so ordinary tool use (TaskUpdate, grep, read, etc.)
      // never spams efficiency-candidates.jsonl or wakes paid Dream runs.
      const isTrackableBashCommand =
        tool === "bash" && commandHead.startsWith("bash: ") && commandHead !== "bash: <redacted>";
      if (isTrackableBashCommand) {
        if (sessionStats.size >= MAX_SESSION_COMMAND_TRACK && !sessionStats.has(commandHead)) {
          const oldestKey = sessionStats.keys().next().value;
          if (oldestKey !== undefined) sessionStats.delete(oldestKey);
        }
        const stat = sessionStats.get(commandHead) ?? {
          count: 0,
          failures: 0,
          emitted: false,
        };
        stat.count += 1;
        if (event?.isError === true) stat.failures += 1;
        sessionStats.set(commandHead, stat);

        if (stat.count >= REPEATED_COMMAND_RUN_MIN && !stat.emitted) {
          stat.emitted = true;
          appendEfficiencyCandidate(cwd, {
            kind: "repeated_command",
            tool,
            commandHead,
            count: stat.count,
            failures: stat.failures,
            ts,
          });
        }
      }
    } catch (err) {
      log.warn("efficiency_tool_result_hook_error", { reason: errMsg(err) });
    }
  });
}
