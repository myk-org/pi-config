/** Local Trail-code integration: code-map tools, per-prompt retrieval, navigation gate. */
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { acquireTokenFileLock } from "../shared/file-lock.js";
import { REDIRECT_TOKEN, skipToCommandWord, unquotedSegments, type ShellSegment } from "./bash-policy.js";
import type { ExtensionAPI, ToolAnnotations } from "@earendil-works/pi-coding-agent";
import { READ_ONLY_LOCAL_ANNOTATIONS, TOOL_NAMESPACES } from "../shared/tool-namespaces.js";
import { Type } from "typebox";
import { createLogger, type Logger } from "../shared/logger.js";
import { isPiOneshotInvocation } from "../shared/oneshot.js";
import { isLiveExtensionCtx } from "../shared/live-ctx.js";
import { deliveredKeys, deliveryKey, visibleMessages } from "../shared/visible-context.js";
import { findSettingsFile, getSetting, parseSettingsFile } from "./project-settings.js";
import { clearSlot, setSlot } from "./status-bar.js";
import { activateLateFallbackTools } from "./codemode-activation.js";
import { mainCheckoutRoot, tryResolveWorktreeRootAsync } from "./utils.js";
import { formatCompactTotal } from "../shared/format-total.js";

const exec = promisify(execFile);
const log = createLogger("trail");
const TIMEOUT_MS = 45_000;
const MAX_BUFFER = 64 * 1024;
const MIN_PROMPT_CHARS = 12;
const QUERY_MAX_CHARS = 2_000;
const QUERY_FALLBACK_CHARS = 200;
const INTERACTIVE_TIMEOUT_MS = 2_000;
// The first retrieval of a session pays process spawn plus map load (median 1.4s, #992), so cold gets a larger ceiling than warm.
const COLD_RETRIEVAL_TIMEOUT_MS = 10_000;
export const TRAIL_QUERY_TOOLS = ["trail_find_code", "trail_find_all", "trail_file_api", "trail_trace_calls", "trail_repo_map"] as const;
/**
 * The five read-only Trail query tools, added to a child's tool list when it declares one.
 *
 * `undefined` deliberately stays `undefined`: it means "this agent declares no list",
 * which the spawner passes as "no --tools restriction". A child with no restriction
 * already gets every tool registered in its own session — including these five, because
 * registerTrail runs there too — so naming them would narrow the child instead of
 * widening it. A declared list gets them appended.
 */
export function withTrailTools(tools: readonly string[] | undefined, enabled: boolean): string[] | undefined {
  if (!tools?.length || !enabled) return tools ? [...tools] : undefined;
  return [...new Set([...tools, ...TRAIL_QUERY_TOOLS])];
}
/**
 * The `--tools` pair a spawner appends to its child command, or `[]` for none.
 * `--tools ""` would restrict a child to zero tools, so only a non-empty list
 * produces the flag; `undefined` (no declared list) stays unrestricted.
 */
export function trailToolsArgs(tools: readonly string[] | undefined, cwd: string): string[] {
  const list = withTrailTools(tools, trailEnabled(cwd));
  return list?.length ? ["--tools", list.join(",")] : [];
}
export type TrailState = "syncing" | "ready" | "stale" | "absent" | "failed";
export type TrailRun = (args: readonly string[], options: { cwd: string; timeoutMs?: number }) => Promise<{ stdout: string; stderr: string; code: number }>;
type GraphStatus = "fresh" | "stale" | "absent";
type Options = { enabled: boolean; setting?: (cwd: string, logger?: Logger) => boolean; executable?: () => Promise<boolean>; graph?: (cwd: string) => Promise<GraphStatus> | GraphStatus; retrieve?: (query: string, cwd: string) => Promise<{ pointers: string[] }>; worktree?: (cwd: string) => Promise<string | null> | string | null; run?: TrailRun; interactiveTimeoutMs?: number; coldTimeoutMs?: number; logger?: Logger };
type StatusTheme = { fg: (color: string, value: string) => string };
type Hit = { title?: string; pointer?: string; snippet?: string; code?: string };
type Ask = { coverage?: number; coverageStrong?: number; hits?: Hit[] };
type TrailNode = { id: string; name: string; path: string };
type TrailEdge = { source: string; target: string; relation: string };
type TrailWiring = { nodes?: TrailNode[]; edges?: TrailEdge[]; meta?: { nodeCount?: number } };
type CachedWiring = {
  mtimeNs: bigint;
  ctimeNs: bigint;
  size: bigint;
  graph: TrailWiring;
  nodeCount: number;
  mapPaths: Set<string>;
  mapDirs: Set<string>;
  nodesById: Map<string, TrailNode>;
  nodeIdsByPath: Map<string, string[]>;
  incomingEdgesByTarget: Map<string, Array<{ edge: TrailEdge; index: number }>>;
};
const WIRING_CACHE_MAX = 8;
const wiringCache = new Map<string, CachedWiring>();

export function clearTrailWiringCache(): void {
  wiringCache.clear();
}

/**
 * Absolute path of the repo's code map, or null when no map exists yet.
 * Upstream keeps the map in `graft/` until a repo is "on trail" and then moves
 * it to `.trail/cache/` (renaming a legacy map itself), so both layouts must be
 * readable here. Filesystem only: this must never spawn the CLI.
 *
 * A wiring file decides, not the directory: an empty `.trail/cache` left behind by
 * an interrupted build must not hide a usable legacy map.
 */
export function trailMapDir(root: string, logger: Logger = log): string | null {
  const trail = join(root, ".trail", "cache");
  if (existsSync(join(trail, ".graph", "wiring.json"))) {
    logger.debug("map_dir_resolved", { root, layout: "trail", dir: trail });
    return trail;
  }
  const legacy = join(root, "graft");
  if (existsSync(join(legacy, ".graph", "wiring.json"))) {
    // Upstream owns this path name; we only read it until trail renames it.
    logger.debug("map_dir_resolved", { root, layout: "legacy", dir: legacy });
    return legacy;
  }
  // No map yet: `.trail/cache` or `.trail/learnings` marks a repo on trail before
  // its first build lands, so that is where a map will appear.
  if (existsSync(trail) || existsSync(join(root, ".trail", "learnings"))) {
    logger.debug("map_dir_resolved", { root, layout: "trail_pending", dir: trail });
    return trail;
  }
  logger.debug("map_dir_resolved", { root, layout: "none" });
  return null;
}
async function pathExists(p: string): Promise<boolean> {
  try { await fsPromises.access(p); return true; } catch { return false; }
}
async function trailMapDirAsync(root: string, logger: Logger = log): Promise<string | null> {
  const trail = join(root, ".trail", "cache");
  if (await pathExists(join(trail, ".graph", "wiring.json"))) {
    logger.debug("map_dir_resolved", { root, layout: "trail", dir: trail });
    return trail;
  }
  const legacy = join(root, "graft");
  if (await pathExists(join(legacy, ".graph", "wiring.json"))) {
    logger.debug("map_dir_resolved", { root, layout: "legacy", dir: legacy });
    return legacy;
  }
  if (await pathExists(trail) || await pathExists(join(root, ".trail", "learnings"))) {
    logger.debug("map_dir_resolved", { root, layout: "trail_pending", dir: trail });
    return trail;
  }
  logger.debug("map_dir_resolved", { root, layout: "none" });
  return null;
}
/** A usable map on disk, not just the `.trail/` marker an unfinished build leaves behind. */
async function mapOnDiskAsync(root: string, logger: Logger = log): Promise<boolean> {
  const dir = await trailMapDirAsync(root, logger);
  return Boolean(dir && await pathExists(join(dir, ".graph", "wiring.json")));
}
function buildCachedWiring(
  graph: TrailWiring,
  st: { mtimeNs: bigint; ctimeNs: bigint; size: bigint },
): CachedWiring {
  const graphNodes = graph.nodes ?? [];
  const mapPaths = new Set<string>();
  const mapDirs = new Set<string>(["."]);
  const nodesById = new Map<string, TrailNode>();
  const nodeIdsByPath = new Map<string, string[]>();

  for (const node of graphNodes) {
    if (!node) continue;
    if (typeof node.id === "string") nodesById.set(node.id, node);
    if (typeof node.path === "string") {
      mapPaths.add(node.path);
      for (let dir = dirname(node.path); dir && dir !== "." && dir !== "/"; dir = dirname(dir)) {
        mapDirs.add(dir);
      }
      if (typeof node.id === "string") {
        let list = nodeIdsByPath.get(node.path);
        if (!list) {
          list = [];
          nodeIdsByPath.set(node.path, list);
        }
        list.push(node.id);
      }
    }
  }

  const incomingEdgesByTarget = new Map<string, Array<{ edge: TrailEdge; index: number }>>();
  const edges = graph.edges ?? [];
  for (let i = 0; i < edges.length; i++) {
    const edge = edges[i];
    if (!edge || typeof edge.target !== "string") continue;
    let list = incomingEdgesByTarget.get(edge.target);
    if (!list) {
      list = [];
      incomingEdgesByTarget.set(edge.target, list);
    }
    list.push({ edge, index: i });
  }

  const nodeCount = Number.isSafeInteger((graph as any)?.meta?.nodeCount)
    ? (graph as any).meta.nodeCount
    : mapPaths.size === graphNodes.length
      ? graphNodes.length
      : graphNodes.filter((n) => typeof n?.path === "string").length;

  return {
    mtimeNs: st.mtimeNs,
    ctimeNs: st.ctimeNs,
    size: st.size,
    graph,
    nodeCount,
    mapPaths,
    mapDirs,
    nodesById,
    nodeIdsByPath,
    incomingEdgesByTarget,
  };
}

function storeCachedWiring(file: string, built: CachedWiring): void {
  if (wiringCache.has(file)) wiringCache.delete(file);
  else if (wiringCache.size >= WIRING_CACHE_MAX) {
    const oldest = wiringCache.keys().next().value;
    if (oldest !== undefined) wiringCache.delete(oldest);
  }
  wiringCache.set(file, built);
}

function getCachedWiring(root: string, logger: Logger = log): CachedWiring | null {
  const dir = trailMapDir(root, logger);
  if (!dir) return null;
  const file = resolve(dir, ".graph/wiring.json");
  try {
    const st = statSync(file, { bigint: true });
    const cached = wiringCache.get(file);
    if (cached && cached.mtimeNs === st.mtimeNs && cached.ctimeNs === st.ctimeNs && cached.size === st.size) {
      logger.debug("wiring_cache_hit", { file });
      return cached;
    }
    const parsed = JSON.parse(readFileSync(file, "utf8")) as TrailWiring;
    const built = buildCachedWiring(parsed, st);
    storeCachedWiring(file, built);
    logger.debug("wiring_cache_parsed", { file, nodes: built.nodeCount, edges: parsed.edges?.length ?? 0 });
    return built;
  } catch {
    wiringCache.delete(file);
    return null;
  }
}

async function getCachedWiringAsync(root: string, logger: Logger = log): Promise<CachedWiring | null> {
  const dir = await trailMapDirAsync(root, logger);
  if (!dir) return null;
  const file = resolve(dir, ".graph/wiring.json");
  try {
    const st = await fsPromises.stat(file, { bigint: true });
    const cached = wiringCache.get(file);
    if (cached && cached.mtimeNs === st.mtimeNs && cached.ctimeNs === st.ctimeNs && cached.size === st.size) {
      logger.debug("wiring_cache_hit", { file });
      return cached;
    }
    const parsed = JSON.parse(await fsPromises.readFile(file, "utf8")) as TrailWiring;
    const built = buildCachedWiring(parsed, st);
    storeCachedWiring(file, built);
    logger.debug("wiring_cache_parsed", { file, nodes: built.nodeCount, edges: parsed.edges?.length ?? 0 });
    return built;
  } catch {
    wiringCache.delete(file);
    return null;
  }
}

function wiring(root: string, logger: Logger = log): TrailWiring | null {
  return getCachedWiring(root, logger)?.graph ?? null;
}
export function trailNodes(root: string, logger: Logger = log): number {
  return getCachedWiring(root, logger)?.nodeCount ?? 0;
}

/** Trail's statusline shape, adapted to Pi's theme API. */
export function formatTrailFooter({ state, tokenSavings }: { state: TrailState; tokenSavings: number; trailReads?: number; sourceReads?: number }, theme?: StatusTheme): string {
  const fg = (color: string, value: string) => theme?.fg(color, value) ?? value;
  // "absent" is deliberately dim, not error-red: the cwd is not a git worktree,
  // so no graph is possible. Reporting that as "failed" made an ordinary
  // directory look like a broken install.
  const freshness = state === "syncing" ? fg("warning", "syncing…") : state === "stale" ? fg("warning", "⚠ stale") : state === "failed" ? fg("error", "failed") : state === "absent" ? fg("dim", "n/a") : fg("success", "✓ synced");
  if (state === "absent") return fg("dim", "◤ trail · n/a");
  const parts = [fg("dim", "◤ ") + fg("accent", "trail"), freshness];
  if (tokenSavings > 0) parts.push(fg("success", `~${formatCompactTotal(tokenSavings)} tok saved`));
  return parts.join(fg("dim", " · "));
}
function text(value: unknown, max = 500): string | null { return typeof value === "string" && value.trim() && value.length <= max && !/[\0\r\n]/.test(value) ? value.trim() : null; }
/**
 * A retrieval query is clamped, never rejected for length: `text()` is a strict
 * validator for pointers and titles, and a realistic task prompt is far longer
 * than its cap (issue #978: every real prompt was read as "no query").
 */
function queryText(value: unknown, max = QUERY_MAX_CHARS): string | null {
  if (typeof value !== "string") return null;
  const query = value.replace(/\0/g, "").replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max).trim();
  return query || null;
}
/**
 * Keyword-shaped retry query for a long prompt whose clamped prefix found nothing:
 * the first sentence, capped, so a task that buries its request below background
 * context still lands a searchable query (issue #978).
 */
function fallbackQuery(query: string): string | null {
  const sentence = query.split(/(?<=[.!?])\s+/)[0] ?? query;
  return queryText(sentence, QUERY_FALLBACK_CHARS);
}
function projectPath(root: string, value: unknown): string | null {
  const file = text(value); if (!file || isAbsolute(file)) return null;
  const absolute = resolve(root, file); if (relative(root, absolute).startsWith("..")) return null;
  try { const realRoot = realpathSync(root); const realFile = realpathSync(absolute); return realFile === realRoot || realFile.startsWith(realRoot + sep) ? file : null; } catch { return null; }
}
/** Repo-relative, forward-slashed path for a user-supplied input, or null when it escapes the repo. */
function repoRelative(root: string, value: unknown): string | null {
  const given = text(value, 4096); if (!given) return null;
  const rel = relative(root, isAbsolute(given) ? given : resolve(root, given));
  return rel.startsWith("..") || isAbsolute(rel) ? null : rel.split(sep).join("/");
}
function samePath(left: string, right: string): boolean { return left === right || left.endsWith(`/${right}`) || right.endsWith(`/${left}`); }
function savedTokens(output: string, logger: Logger = log): number {
  const matches = [...output.matchAll(/\[trail\] tokens saved ≈ ([\d,]+)/g)];
  const total = matches.reduce((sum, match) => sum + (Number(match[1].replaceAll(",", "")) || 0), 0);
  logger.debug("saved_tokens", { matches: matches.length, total });
  return total;
}
async function savingsStoreAsync(ctx: any, root: string, logger: Logger = log): Promise<string> {
  let id: unknown = process.env.PI_SUBAGENT_CHILD === "1" ? process.env.__PI_PARENT_SESSION_ID : undefined;
  const source = id ? "parent" : "session";
  try { id ||= ctx.sessionManager?.getSessionId?.(); } catch { logger.debug("savings_store_resolved", { source, available: false }); return ""; }
  if (typeof id !== "string" || !id) { logger.debug("savings_store_resolved", { source, available: false }); return ""; }
  const dir = join(root, ".pi", "tmp");
  await fsPromises.mkdir(dir, { recursive: true, mode: 0o700 });
  await fsPromises.chmod(dir, 0o700);
  logger.debug("savings_store_resolved", { source, available: true });
  return join(dir, `trail-savings-${createHash("sha256").update(id).digest("hex")}.json`);
}
function validSavings(value: unknown): number { return Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : 0; }
function readSavings(file: string): number {
  if (!file) return 0;
  try { return validSavings(JSON.parse(readFileSync(file, "utf8"))?.tokenSavings); } catch { return 0; }
}
async function readSavingsAsync(file: string): Promise<number> {
  if (!file) return 0;
  try { return validSavings(JSON.parse(await fsPromises.readFile(file, "utf8"))?.tokenSavings); } catch { return 0; }
}
function writeSavings(file: string, delta: number, logger: Logger = log): number {
  if (!file || !delta) return readSavings(file);
  const lock = `${file}.lock`;
  const release = acquireTokenFileLock(lock, {
    attempts: 100,
    sleepMs: 2,
    linkTemp: true,
    uniqueClaim: true,
    onError: (code) => logger.warn("savings_persist_failed", { code }),
  });
  if (!release) return readSavings(file);
  const valueTmp = `${file}.${randomUUID()}.tmp`;
  try {
    const total = readSavings(file) + delta;
    writeFileSync(valueTmp, JSON.stringify({ tokenSavings: total }), { mode: 0o600 });
    renameSync(valueTmp, file);
    return total;
  } catch (error: any) {
    logger.warn("savings_persist_failed", { code: error?.code });
    return readSavings(file);
  } finally {
    try { unlinkSync(valueTmp); } catch {}
    release();
  }
}
function toolText(content: unknown): string { return Array.isArray(content) ? content.map((part: any) => typeof part?.text === "string" ? part.text : "").join("\n") : ""; }
/**
 * The command that actually does the work: the first segment, skipping a leading
 * `cd` (a location change, not the command). Anything after a pipe only filters
 * the previous command's stdout, so `cat log | grep x` never navigates.
 */
function firstCommand(command: unknown, shell: ShellKind = "bash"): string | null {
  const text = String(command ?? "").trim();
  // A DEFINITION runs nothing: `f() { rg foo src; }` only declares a body.
  if (/^(?:function\s|[A-Za-z_]\w*\s*\(\))/.test(text)) return null;
  // Quote-aware: splitting `|` by hand cut `rg 'foo|bar' /indexed.ts` at the alternation, so the
  // search looked pathless and its indexed path vanished from the gate's view. The first segment is
  // the producer; anything after a pipe only filters its stdout.
  const segments = unquotedSegments(text, {
    doubleQuoteEscapes: shell !== "powershell",
    backslashEscapes: shell !== "powershell",
  })
    .filter(segment => segment.depth === 0)
    .map(segment => segment.text.trim())
    .filter(part => part.length > 0 && !/^cd(\s|$)/.test(part));
  return segments[0] ?? null;
}
export function classifyToolUse(name: unknown, input?: any): "trail" | "source" | null {
  const tool = typeof name === "string" ? name.toLowerCase() : "";
  if (tool.startsWith("trail_")) return "trail";
  if (["read", "grep", "find", "ls"].includes(tool)) return "source";
  if (tool !== "bash" && tool !== "powershell") return null;
  // `trail ask …` typed in the shell is a Trail read, not source reading.
  const head = (firstCommand(input?.command, tool === "powershell" ? "powershell" : "bash") ?? "").trim().split(/\s+/)[0] ?? "";
  return head.split("/").pop()!.toLowerCase() === "trail" ? "trail" : null;
}
const MAP_RULE = "This project has a Trail code map. Start every code exploration with trail_find_code (describe the concept, not an identifier) before read/grep/find/glob or shell searches; it returns ranked file:line hits with source inlined.";
/**
 * What each session's prompt already carries: MAP_RULE and the trail_* tools. Dropping one for a
 * turn (a reload, a sync, a missing map) and adding it back changes the prompt twice and misses
 * the whole prompt cache each time (#2089). On `globalThis` because `/reload` re-evaluates this
 * module.
 */
type PromptPart = "rule" | "tools";
const PROMPT_PARTS_SYMBOL = Symbol.for("pi-config.trailPromptParts");
function promptParts(): Map<string, Set<PromptPart>> {
  const host = globalThis as { [PROMPT_PARTS_SYMBOL]?: Map<string, Set<PromptPart>> };
  return (host[PROMPT_PARTS_SYMBOL] ??= new Map());
}
function promptSessionKey(ctx: any): string {
  try { return String(ctx?.sessionManager?.getSessionId?.() ?? ""); } catch { return ""; }
}
function promptHas(ctx: any, part: PromptPart): boolean {
  return promptParts().get(promptSessionKey(ctx))?.has(part) === true;
}
function keepInPrompt(ctx: any, part: PromptPart): void {
  const key = promptSessionKey(ctx);
  if (key) promptParts().set(key, (promptParts().get(key) ?? new Set()).add(part));
}
function forgetPromptParts(ctx: any): void { promptParts().delete(promptSessionKey(ctx)); }
const BUILD_NOTE = "[trail] This project has no code map yet. A bounded background `trail build` is starting now; trail_find_code (and the other trail_* tools) will return ranked file:line hits once it lands. This turn runs without the navigation gate — navigate the source directly.";
const SYNCING_NOTE = "[trail] Code map initialization/sync is still running in the background. This turn runs without the navigation gate — navigate the source directly.";
function isPromiseLike<T>(value: T | PromiseLike<T>): value is PromiseLike<T> {
  return value !== null && (typeof value === "object" || typeof value === "function") && typeof (value as PromiseLike<T>).then === "function";
}
/**
 * This turn's query, and where it came from. A subagent task starts its run as
 * a custom message (`event.prompt` is undefined), and that turn needs the same
 * retrieval and gate as a user prompt (issue #978, G2).
 */
function promptQuery(event: any): { query: string | null; querySource: "prompt" | "custom_message" | "none" } {
  const prompt = queryText(event?.prompt);
  if (prompt) return { query: prompt, querySource: "prompt" };
  if (event?.messageType !== "custom") return { query: null, querySource: "none" };
  const content = event?.message?.content;
  const raw = typeof content === "string" ? content : Array.isArray(content) ? content.filter((part: any) => typeof part?.text === "string").map((part: any) => part.text).join(" ") : "";
  return { query: queryText(raw), querySource: "custom_message" };
}
function substantive(query: string): boolean { return query.length >= MIN_PROMPT_CHARS && !query.startsWith("/"); }
/**
 * The repo-relative path a pointer names. The live CLI emits `path:L3-L6`
 * (`L3`, `3-6`, `12`, `12:5` also appear) and comma-joined lists, so the span
 * and any list tail are stripped: the gate compares plain paths. Anything not
 * path-shaped returns null, so a bogus pointer can never widen the gate.
 */
export function pointerPath(pointer: string): string | null {
  const first = pointer.split(",")[0]?.trim() ?? "";
  const path = first.replace(/:L?\d+(?:-L?\d+)?(?::\d+)?$/, "");
  if (!path || /\s/.test(path) || isAbsolute(path) || /^[A-Za-z]:[\\/]/.test(path)) return null;
  return /[/.]/.test(path) ? path : null;
}
/** The CLI may print a note line ("refreshed the graph…", "tokens saved ≈ …") before the JSON. */
function parseAsk(stdout: string): Ask | null {
  const start = stdout.indexOf("{"); const end = stdout.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(stdout.slice(start, end + 1)) as Ask; } catch { return null; }
}
const SEARCH_BINARIES = new Set(["rg", "grep", "egrep", "fgrep", "find", "fd", "ag", "ack"]);
/** Executors that still name the command they run. `rtk` is NOT listed: it is handled by the
 *  shared `skipToCommandWord` parser along with the control keywords and inline assignments. */
const SEARCH_WRAPPERS = new Set(["sudo", "env", "time", "command", "nice", "exec"]);
/**
 * The search binary a command runs first, if any — the binary is the first token
 * after env assignments and wrappers, and may be path-qualified (`/usr/bin/rg`,
 * which agents do use). `git grep` counts; an argument that merely says `rg`
 * (`echo rg`) does not, because it is not the command.
 */
/** A redirection operator that stands alone takes the next token as its destination. */
const BARE_REDIRECT = /^(?:[0-9]*>{1,2}|&>|[0-9]*<)$/;

/** Operands of a search: quote-stripped, with redirections and their destinations dropped.
 *  The redirect test runs on the RAW token — `'<'` is a quoted pattern, not an operator, and
 *  stripping the quotes first turned it into one and shifted every later operand. */
/** Flags whose VALUE is the next token, PER BINARY: `grep -E` is a boolean (extended regexp) while
 *  `rg -E` takes an encoding, and `grep -r` is recursive while `rg -r` takes a replacement. One shared
 *  set got that wrong and turned a following path into a flag value, exempting an indexed search. */
const GREP_VALUE_FLAGS = new Set([
  "-e", "-f", "--regexp", "--file", "-m", "--max-count", "-A", "-B", "-C", "--context", "-d", "-D", "--devices",
  "--directories", "--include", "--include-dir", "--exclude", "--exclude-dir", "--label",
  "--binary-files",
]);
const RG_VALUE_FLAGS = new Set([
  "-e", "-f", "--regexp", "--file", "-g", "--glob", "--iglob", "-t", "-T", "--type", "--type-not", "-m", "--max-count",
  "--max-depth", "-A", "-B", "-C", "--context", "--color", "--colors", "--sort", "--sortr",
  "--threads", "-j", "--encoding", "-E", "-r", "--replace", "-M", "--max-columns", "--max-filesize",
  "--pre", "--pre-glob", "--ignore-file", "--path-separator", "--field-match-separator",
  "--field-context-separator", "--max-filesize", "--dfa-size-limit", "--regexp-size-limit",
]);
/** `-e PATTERN` / `-f FILE` supply the pattern, so EVERY remaining operand is a path. Without this the
 *  first path was discarded as "the pattern" and an indexed search looked patternless. */
const PATTERN_FLAGS = new Set(["-e", "-f", "--regexp", "--file"]);
/** Non-path value flags for `fd` (never includes `--base-directory`/`--search-path` so paths cannot hide). */
const FD_VALUE_FLAGS = new Set([
  "-e", "--extension", "-t", "--type", "-E", "--exclude", "-d", "--max-depth", "--min-depth",
  "--exact-depth", "-c", "--color", "-S", "--size", "--changed-within", "--changed-before",
  "-j", "--threads", "--max-results", "--format", "-o", "--owner",
]);
const FD_FAIL_CLOSED_FLAGS = new Set(["-x", "--exec", "-X", "--exec-batch", "-C", "--base-directory", "--search-path"]);

function valueFlagsFor(binary: string): Set<string> {
  if (binary === "rg") return RG_VALUE_FLAGS;
  if (binary === "grep" || binary === "git grep" || binary === "egrep" || binary === "fgrep") return GREP_VALUE_FLAGS;
  if (binary === "fd") return FD_VALUE_FLAGS;
  // find/ag/ack: skip nothing, so nothing can be mistaken for a path operand.
  return new Set<string>();
}

type ShellKind = "bash" | "powershell";

/** Split a single shell command segment on unquoted whitespace while keeping quotes intact
 *  (so redirect detection still sees raw quotes) and preserving exact whitespace inside quotes.
 *  Strips POSIX backslash-newline continuations outside single quotes in bash mode, keeps
 *  backslashes literal in powershell mode, and reports `unclosedQuote: true` on unbalanced quotes. */
function tokenizeSegment(text: string, shell: ShellKind = "bash"): { tokens: string[]; unclosedQuote: boolean } {
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;
  const backslashEscapes = shell !== "powershell";

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (backslashEscapes && quote === '"' && ch === "\\") {
        // POSIX line continuation inside double quotes removes both `\` and newline.
        if (text[i + 1] === "\n") { i++; continue; }
        if (text[i + 1] === "\r" && text[i + 2] === "\n") { i += 2; continue; }
        current += ch;
        if (i + 1 < text.length) current += text[++i]!;
        continue;
      }
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (backslashEscapes && ch === "\\") {
      // POSIX line continuation outside quotes removes both `\` and newline without splitting.
      if (text[i + 1] === "\n") { i++; continue; }
      if (text[i + 1] === "\r" && text[i + 2] === "\n") { i += 2; continue; }
    }
    if (/\s/.test(ch)) {
      if (inToken) { tokens.push(current); current = ""; inToken = false; }
      continue;
    }
    inToken = true;
    if (backslashEscapes && ch === "\\") {
      current += ch;
      if (i + 1 < text.length) current += text[++i]!;
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    current += ch;
  }
  if (inToken) tokens.push(current);
  return { tokens, unclosedQuote: quote !== null };
}

type SearchOperand = { value: string; quote: "'" | '"' | null };

/** Strip a single enclosing pair of matching quotes (`'...'` or `"..."`), preserving unquoted
 *  backslashes (Windows/PowerShell paths, `\~`) and leaving mixed-fragment tokens untouched so
 *  unquoted shell globs cannot be hidden behind a literal filename. */
function stripOuterQuotes(raw: string, shell: ShellKind = "bash"): SearchOperand {
  if (raw.length < 2) return { value: raw, quote: null };
  const first = raw[0];
  if (first !== "'" && first !== '"') return { value: raw, quote: null };
  const backslashEscapes = shell !== "powershell";
  for (let i = 1; i < raw.length; i++) {
    const ch = raw[i]!;
    if (backslashEscapes && first === '"' && ch === "\\" && i + 1 < raw.length) {
      i++;
      continue;
    }
    if (ch === first) {
      if (i !== raw.length - 1) return { value: raw, quote: null };
      if (first === "'") return { value: raw.slice(1, -1), quote: "'" };
      const inner = backslashEscapes ? raw.slice(1, -1).replace(/\\(["\\$`])/g, "$1") : raw.slice(1, -1);
      return { value: inner, quote: '"' };
    }
  }
  return { value: raw, quote: null };
}

const FIND_STANDALONE_FLAGS = new Set(["-H", "-L", "-P", "-x", "-E", "-X", "-s"]);
// Only `(` and `!` (plus `-...` of length > 1) can start a `find` expression; standalone `,` and
// `)` before the expression are valid starting-point filenames in GNU `find`.
const FIND_EXPR_STARTERS = new Set(["(", "!"]);
const FIND_FAIL_CLOSED_PREDICATES = new Set(["-exec", "-execdir", "-ok", "-okdir", "-files0-from"]);
const FIND_ONE_ARG_PREDICATES = new Set([
  "-name", "-iname", "-path", "-ipath", "-wholename", "-iwholename", "-lname", "-ilname",
  "-regex", "-iregex", "-regextype", "-type", "-xtype", "-maxdepth", "-mindepth", "-perm",
  "-user", "-group", "-uid", "-gid", "-size", "-mtime", "-atime", "-ctime", "-mmin", "-amin",
  "-cmin", "-newer", "-anewer", "-cnewer", "-samefile", "-inum", "-links", "-fstype",
  "-printf", "-fprint", "-fprint0", "-fls", "-context", "-used",
]);

// Only characters guaranteed never to start a `$` expansion inside double quotes in Bash/POSIX
// or PowerShell (closing `"`, whitespace, regex group/alternation end `)`/`|`). Everything else
// after `$` (including Bash `$[...]` arithmetic and PowerShell non-ASCII variables) fails closed.
const DOUBLE_QUOTE_LITERAL_AFTER_DOLLAR_RE = /^[\s")|]?$/;

/** True when a raw shell token contains active (unquoted/unescaped) expansion syntax that can
 *  change argv words or execute subcommands (`$`, backticks, unquoted globs/braces). */
function hasActiveShellExpansion(raw: string, shell: ShellKind): boolean {
  const backslashEscapes = shell !== "powershell";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (backslashEscapes && ch === "\\" && i + 1 < raw.length) { i++; continue; }
      if (!backslashEscapes && ch === "`" && i + 1 < raw.length) { i++; continue; }
      if (ch === '"') { quote = null; continue; }
      if (
        (ch === "$" && !DOUBLE_QUOTE_LITERAL_AFTER_DOLLAR_RE.test(raw[i + 1] ?? "")) ||
        (backslashEscapes && ch === "`")
      ) {
        return true;
      }
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (backslashEscapes && ch === "\\" && i + 1 < raw.length) { i++; continue; }
    if (!backslashEscapes && ch === "`" && i + 1 < raw.length) { i++; continue; }
    if (SHELL_META_RE.test(ch)) return true;
  }
  return false;
}

/** Decode shell quotes/escapes in a single `find` token for flag and predicate classification. */
function decodeFindWord(raw: string, shell: ShellKind): string {
  if (shell === "powershell") return stripOuterQuotes(raw, shell).value;
  let out = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote === "'") {
      if (ch === "'") { quote = null; continue; }
      out += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < raw.length && /["\\$`]/.test(raw[i + 1]!)) {
        out += raw[++i]!;
        continue;
      }
      if (ch === '"') { quote = null; continue; }
      out += ch;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === "\\" && i + 1 < raw.length) { out += raw[++i]!; continue; }
    out += ch;
  }
  return out;
}

/** Parse POSIX/GNU/BSD `find [flags] [starting-points...] [expression]`, collecting only
 *  starting-point paths and marking fail-closed on `-exec`/`-execdir`/`-ok`/`-okdir`/`-files0-from`
 *  or active shell expansions that can alter which predicate runs. */
function findOperands(raw: string[], shell: ShellKind): { operands: SearchOperand[]; patternFromFlag: boolean; failClosed: boolean } {
  const failClosed = (): { operands: SearchOperand[]; patternFromFlag: boolean; failClosed: boolean } => ({
    operands: [{ value: ".", quote: null }],
    patternFromFlag: false,
    failClosed: true,
  });
  const argv: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const token = raw[i]!;
    if (REDIRECT_TOKEN.test(token)) {
      if (BARE_REDIRECT.test(token)) i++; // `> /dev/null`: drop the destination too
      continue;
    }
    argv.push(token);
  }
  const operands: SearchOperand[] = [];
  let inFlags = true;
  let exprStart = argv.length;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (inFlags && hasActiveShellExpansion(token, shell)) {
      log.debug("find_flag_expansion_fail_closed", { token });
      return failClosed();
    }
    const word = decodeFindWord(token, shell);
    if (inFlags) {
      if (word === "--") { inFlags = false; continue; }
      if (FIND_STANDALONE_FLAGS.has(word) || /^-O\d*$/.test(word)) continue;
      if (word === "-D") {
        if (i + 1 >= argv.length || hasActiveShellExpansion(argv[i + 1]!, shell)) return failClosed();
        i++;
        continue;
      }
      if (word === "-f") {
        if (i + 1 >= argv.length) return failClosed();
        operands.push(stripOuterQuotes(argv[++i]!, shell));
        continue;
      }
    }
    if (FIND_EXPR_STARTERS.has(word) || (word.length > 1 && word.startsWith("-"))) {
      exprStart = i;
      break;
    }
    inFlags = false;
    operands.push(stripOuterQuotes(token, shell));
  }
  for (let i = exprStart; i < argv.length; i++) {
    const rawTok = argv[i]!;
    if (hasActiveShellExpansion(rawTok, shell)) {
      log.debug("find_expr_expansion_fail_closed", { token: rawTok });
      return failClosed();
    }
    const word = decodeFindWord(rawTok, shell);
    if (FIND_FAIL_CLOSED_PREDICATES.has(word)) {
      log.debug("find_exec_fail_closed", { action: word });
      return failClosed();
    }
    const skipArgs = word === "-fprintf"
      ? 2
      : FIND_ONE_ARG_PREDICATES.has(word) || /^-newer[aBcm][aBcmt]$/.test(word)
        ? 1
        : 0;
    for (let s = 0; s < skipArgs && i + 1 < argv.length; s++) {
      const argTok = argv[++i]!;
      if (hasActiveShellExpansion(argTok, shell)) {
        log.debug("find_expr_expansion_fail_closed", { token: argTok });
        return failClosed();
      }
    }
  }
  return {
    operands: operands.length > 0 ? operands : [{ value: ".", quote: null }],
    patternFromFlag: false,
    failClosed: false,
  };
}

function searchOperands(raw: string[], binary: string, shell: ShellKind = "bash"): { operands: SearchOperand[]; patternFromFlag: boolean; failClosed?: boolean; recursive?: boolean } {
  if (binary === "find") return findOperands(raw, shell);
  const valueFlags = valueFlagsFor(binary);
  const operands: SearchOperand[] = [];
  let patternFromFlag = false;
  let recursive = false;
  let endOfOptions = false;
  const isGrepFamily = binary === "grep" || binary === "egrep" || binary === "fgrep";
  for (let i = 0; i < raw.length; i++) {
    const token = raw[i]!;
    if (REDIRECT_TOKEN.test(token)) {
      if (BARE_REDIRECT.test(token)) i++; // `> /dev/null`: drop the destination too
      continue;
    }
    const parsed = stripOuterQuotes(token, shell);
    const value = parsed.value;
    if (!endOfOptions) {
      if (value === "--") {
        endOfOptions = true;
        continue;
      }
      if (binary === "fd") {
        if (
          FD_FAIL_CLOSED_FLAGS.has(value) ||
          value.startsWith("--base-directory=") ||
          value.startsWith("--search-path=") ||
          value.startsWith("--exec=") ||
          value.startsWith("--exec-batch=")
        ) {
          return { operands, patternFromFlag, failClosed: true };
        }
        // Walk bundled/attached short flags left-to-right and STOP at the first value-taking flag:
        // - `-etxt` / `'-E*.txt'` checks raw `token` (not quote-stripped `value`) for active shell expansion
        // - `-He md` (value-taking flag at end of bundle) consumes `md` as its value (checking expansion too)
        // - `-Hx` / `-xecho` / `-Cdir` fail closed (#1735).
        if (!value.startsWith("--") && value.startsWith("-") && value.length > 2) {
          let bundleConsumesNext = false;
          for (let fi = 1; fi < value.length; fi++) {
            const flagChar = value[fi]!;
            if (flagChar === "x" || flagChar === "X" || flagChar === "C") {
              return { operands, patternFromFlag, failClosed: true };
            }
            if (FD_VALUE_FLAGS.has(`-${flagChar}`)) {
              if (fi === value.length - 1) {
                bundleConsumesNext = true;
              } else if (hasActiveShellExpansion(token, shell)) {
                return { operands, patternFromFlag, failClosed: true };
              }
              break;
            }
          }
          if (bundleConsumesNext && i + 1 < raw.length) {
            if (hasActiveShellExpansion(raw[i + 1]!, shell)) {
              return { operands, patternFromFlag, failClosed: true };
            }
            i++;
            continue;
          }
        }
      }
      if (isGrepFamily) {
        const isRecurseAction = (val: string, rawTok: string): boolean =>
          hasActiveShellExpansion(rawTok, shell) || (val !== "read" && val !== "skip");
        if (
          value === "--recursive" ||
          value === "--dereference-recursive" ||
          (value.startsWith("--directories=") && isRecurseAction(value.slice("--directories=".length), token)) ||
          ((value === "-d" || value === "--directories") &&
            i + 1 < raw.length &&
            isRecurseAction(stripOuterQuotes(raw[i + 1]!, shell).value, raw[i + 1]!))
        ) {
          recursive = true;
        } else if (!value.startsWith("--") && value.startsWith("-") && value.length > 1) {
          let bundleConsumesNext = false;
          for (let fi = 1; fi < value.length; fi++) {
            const c = value[fi]!;
            if (c === "e" || c === "f") {
              patternFromFlag = true;
              if (fi === value.length - 1) bundleConsumesNext = true;
              break;
            }
            if (c === "r" || c === "R") { recursive = true; continue; }
            if (c === "d") {
              if (fi === value.length - 1) {
                bundleConsumesNext = true;
                if (i + 1 < raw.length && isRecurseAction(stripOuterQuotes(raw[i + 1]!, shell).value, raw[i + 1]!)) {
                  recursive = true;
                }
              } else if (isRecurseAction(value.slice(fi + 1), token)) {
                recursive = true;
              }
              break;
            }
            if (valueFlags.has(`-${c}`)) {
              if (fi === value.length - 1) bundleConsumesNext = true;
              break;
            }
          }
          if (bundleConsumesNext && i + 1 < raw.length) {
            i++;
            continue;
          }
        }
      }
      // `-ePATTERN` / `--regexp=PATTERN` carry the pattern inline for grep/rg (NOT `fd`, where `-e` is `--extension`).
      if (binary !== "fd" && (PATTERN_FLAGS.has(value) || /^-[ef]./.test(value) || /^--(?:regexp|file)=/.test(value))) {
        patternFromFlag = true;
      }
      if (valueFlags.has(value) && i + 1 < raw.length) {
        // For `fd`, fail closed if a value flag's argument contains active shell expansion
        // (e.g. `fd -e $EXT . .pi/tmp` could word-split an indexed path into argv) (#1735).
        if (binary === "fd" && hasActiveShellExpansion(raw[i + 1]!, shell)) {
          return { operands, patternFromFlag, failClosed: true };
        }
        // `--iglob x`, `-e PATTERN` (grep/rg), `-e md` (fd): drop the flag's value token (already quote-intact).
        i++;
        continue;
      }
      if (value.length > 1 && value.startsWith("-")) continue;
    }
    operands.push(parsed);
  }
  return { operands, patternFromFlag, recursive };
}

function searchCommand(command: unknown, shell: ShellKind = "bash"): { binary: string; operands: SearchOperand[]; directories: string[]; patternFromFlag: boolean; unclosedQuote: boolean; failClosed?: boolean; recursive?: boolean } | null {
  const first = firstCommand(command, shell);
  if (!first) return null;
  const { tokens: raw, unclosedQuote } = tokenizeSegment(first.trim(), shell);
  if (raw.length === 0) return null;
  // A DEFINITION runs nothing: `function f { rg foo src; }` only declares a body.
  if (/^(?:function$|[A-Za-z_]\w*\(\)$)/.test(raw[0] ?? "")) return null;
  const tokens = raw.map(token => stripOuterQuotes(token, shell).value);
  // Shares the one parser for "what does this segment actually run" — assignments, control
  // keywords and transparent wrappers (`rtk`, `sudo`, `env`) included, so a wrapper can never be
  // handled in one place and forgotten in another.
  // The shared parser owns `rtk` and the other transparent prefixes (PR #996); the executors
  // below it — whose own directory options are parsed elsewhere — are skipped here.
  let index = skipToCommandWord(tokens);
  // Executors and inline assignments interleave (`env FOO=1 rg …`), so both are consumed here.
  for (;;) {
    const word = tokens[index];
    if (word === undefined) break;
    if (SEARCH_WRAPPERS.has(word.toLowerCase()) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) { index++; continue; }
    break;
  }
  const head = tokens[index];
  if (!head) return null;
  const binary = head.split("/").pop()!.toLowerCase();
  // Git takes global options between `git` and its subcommand (`-C src`,
  // `--no-pager`, `-c k=v`), so `grep` is not necessarily the next token.
  if (binary === "git") {
    // Only this region — between `git` and its subcommand — holds global options. Scanning the
    // whole segment would read grep's own `-C3` (context lines) as a directory switch.
    // Repeated `-C` composes in order: `git -C a -C b grep` searches `a/b`. Keep them all.
    const directories: string[] = [];
    for (let i = index + 1; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (token.startsWith("-")) {
        if (token === "-C" || token === "-c") { if (token === "-C") directories.push(tokens[i + 1] ?? ""); i++; continue; }
        if (token.startsWith("-C") && token.length > 2) { directories.push(token.slice(2)); continue; }
        continue;
      }
      // A bare `grep` subcommand searches; `--grep=x` on another subcommand is a filter.
      if (token.toLowerCase() !== "grep") return null;
      const gitGrep = searchOperands(raw.slice(i + 1), "git grep", shell);
      return { binary: "git grep", operands: gitGrep.operands, directories, patternFromFlag: gitGrep.patternFromFlag, unclosedQuote, failClosed: gitGrep.failClosed === true };
    }
    return null;
  }
  // Redirections are plumbing, not operands: `grep -rn E1 .pi/tmp 2>/dev/null` searches `.pi/tmp`.
  if (!SEARCH_BINARIES.has(binary)) return null;
  const parsed = searchOperands(raw.slice(index + 1), binary, shell);
  return { binary, operands: parsed.operands, directories: [], patternFromFlag: parsed.patternFromFlag, unclosedQuote, failClosed: parsed.failClosed === true, recursive: parsed.recursive === true };
}
function searchBinary(command: unknown, shell: ShellKind = "bash"): string | null { return searchCommand(command, shell)?.binary ?? null; }
/** `prefix` with exactly one trailing separator — `/` must not become `//`, which made every
 *  ancestor test against the filesystem root answer false. */
function dirPrefix(directory: string): string {
  return directory.endsWith(sep) ? directory : directory + sep;
}

/** Search operands the map cannot answer are not blind navigation.
 *
 *  Inside the checkout that is decided by the MAP, not by .gitignore: a directory is exempt only
 *  when no indexed file lies beneath it, so an ignored folder holding mapped code still gates, and
 *  no subprocess runs in the synchronous tool_call handler. Outside the checkout only an ancestor
 *  of the root still gates (`rg foo ..` recurses back in); a sibling checkout, a plain non-git
 *  folder, or this repo's gitignored scratch (`.pi/tmp`) is another directory's business.
 *  Real paths are compared, so an external symlink into the checkout resolves back inside. */
/** Shell segments that can each run a search, with the facts the gate needs: whether the segment only
 *  runs conditionally, whether it is a PIPELINE STAGE (reads stdin — its `cd` does not move this
 *  shell and its `grep` searches no directory), and whether anything was backgrounded.
 *
 *  Quote-aware: splitting `|` by hand cut `rg 'a|b' /f.ts` in half. The shared splitter marks a
 *  pipeline stage and a `&` job the same way (`backgrounded`), because both run in a subshell, so the
 *  separator is inspected here to tell them apart. */
/** True when a search binary in a pipeline stage searches the filesystem even with zero path operands
 *  (`find`, `fd`, `git grep`, or recursive `grep -r`/`-R`/`--recursive`/`--directories=recurse`),
 *  using parsed options (never raw-text regexes that could match a pattern). */
function isFilesystemPipelineSearch(staged: { binary: string; recursive?: boolean }): boolean {
  return staged.binary === "find" || staged.binary === "fd" || staged.binary === "git grep" || staged.recursive === true;
}

function commandSegments(command: unknown, logger: Logger = log, shell: ShellKind = "bash"): {
  segments: { text: string; conditional: boolean; pipelineStage: boolean; followedByPipe: boolean }[];
  backgroundJob: boolean;
} {
  const raw = String(command ?? "");
  const segments: { text: string; conditional: boolean; pipelineStage: boolean; followedByPipe: boolean }[] = [];
  let backgroundJob = false;
  let previousEnd: number | null = null;
  for (const segment of unquotedSegments(raw, {
    doubleQuoteEscapes: shell !== "powershell",
    backslashEscapes: shell !== "powershell",
  })) {
    if (segment.depth !== 0) continue;
    const text = segment.text.trim();
    if (text.length === 0) continue;
    const separator = previousEnd === null ? "" : raw.slice(previousEnd, segment.start).trim();
    previousEnd = segment.start + segment.text.length;
    if (separator === "&") backgroundJob = true;
    const isPipe = separator.startsWith("|") && !separator.startsWith("||");
    if (isPipe && segments.length > 0) {
      segments[segments.length - 1]!.followedByPipe = true;
    }
    segments.push({
      text,
      conditional: segment.conditional === true,
      pipelineStage: isPipe,
      followedByPipe: false,
    });
  }
  logger.debug("gate_search_segments", { count: segments.length, backgroundJob, command: raw.slice(0, 200) });
  return { segments, backgroundJob };
}

/** The directory a `cd <target>` moves to, or null when it cannot be known statically. */
function cdBase(current: string, targetRaw: string, logger: Logger, home: string | null): string | null {
  const raw = String(targetRaw ?? "").trim().replace(/^["']|["']$/g, "");
  // `cd ~/x` moves to the real home; anything still carrying a shell metacharacter (`~user`, `$VAR`)
  // stays unmodellable, so the gate stays closed.
  const target = expandHome(raw, home);
  if (!target || target === "-" || /[$`*?~]/.test(target)) {
    logger.debug("gate_search_base", { reason: "unmodellable_cd", target: raw });
    return null;
  }
  try {
    // Logical resolution matches Bash's default `cd -L` for `..` inside a single target, then
    // resolves symlinks on the resulting directory to compare against canonical `root`.
    const next = realpathSync(resolve(current, target));
    if (!statSync(next).isDirectory()) throw new Error("not a directory");
    return next;
  } catch {
    logger.debug("gate_search_base", { reason: "cd_target_unusable", target });
    return null;
  }
}

export function unindexedSearch(
  command: unknown,
  mapPaths: Set<string>,
  root: string,
  logger: Logger = log,
  shell: ShellKind = "bash",
  mapDirs?: ReadonlySet<string>,
): boolean {
  const split = commandSegments(command, logger, shell);
  // The home a `~` in THIS command names, or null when the shell's answer cannot be known.
  const home = shellExpandsTilde(String(command ?? "")) ? homedir() : null;
  // `cd build & rg foo .` runs the cd in a subshell: not worth modelling. Detected from the separator
  // rather than by regex on raw text — `rg 'a&b'` is a pattern, not a background job.
  if (split.backgroundJob) {
    logger.debug("gate_search_base", { reason: "background_job", command: String(command ?? "").slice(0, 200) });
    return false;
  }
  // EVERY search segment is classified. Reading only the first let `cd /foreign; rg x; rg secret
  // /checkout/f` exempt the whole call on the first search's foreign base.
  let base = root;
  let sawSearch = false;
  for (const segment of split.segments) {
    if (segment.pipelineStage) {
      // A pipeline stage never moves this shell, so its `cd` is ignored. Its search usually reads
      // stdin, but `rg foo . | rg secret /indexed/file` DOES search the file it names — classify any
      // stage that carries an explicit path, and skip only the pure filters.
      if (/^cd(\s|$)/.test(segment.text)) continue;
      const staged = searchCommand(segment.text, shell);
      if (!staged) continue;
      if (staged.unclosedQuote || staged.failClosed) return false;
      const rawStagedPaths = staged.binary === "find" || staged.patternFromFlag
        ? staged.operands
        : staged.operands.slice(1);
      // In a pipeline stage, a lone `-` path operand explicitly reads stdin (even with `grep -r pat -`).
      const hadExplicitStdinDash =
        STDIN_DASH_BINARIES.has(staged.binary) && rawStagedPaths.some((op) => op.value === "-");
      const stagedPaths = STDIN_DASH_BINARIES.has(staged.binary)
        ? rawStagedPaths.filter(op => op.value !== "-")
        : rawStagedPaths;
      // Only treat zero-path stages as filesystem searches when the command genuinely searches
      // the filesystem (`find`, `fd`, `git grep`, or recursive `grep` WITHOUT explicit `-` stdin).
      if (stagedPaths.length === 0 && (hadExplicitStdinDash || !isFilesystemPipelineSearch(staged))) continue;
      // `git -C repo grep …` searches repo, which the stage's own base must reflect.
      let stagedBase = base;
      for (const directory of staged.directories) {
        const next = cdBase(stagedBase, directory, logger, home);
        if (next === null) return false;
        stagedBase = next;
      }
      if (!exemptSegment(staged, stagedBase, mapPaths, root, logger, home, shell, stagedPaths, mapDirs)) return false;
      sawSearch = true;
      continue;
    }
    const cd = /^cd(?:\s+(.*))?$/.exec(segment.text);
    if (cd) {
      // A `cd` piped into another command (`cd dir | find ...`) runs in its own pipeline subshell
      // and NEVER changes the subsequent stage's working directory (#1735).
      if (segment.followedByPipe) continue;
      // A `cd` that only runs when an earlier command succeeded cannot be modelled:
      // `rg foo /tmp && false && cd /tmp; rg secret .` searches the checkout, not /tmp.
      if (segment.conditional) {
        logger.debug("gate_search_base", { reason: "conditional_cd", command: String(command).slice(0, 200) });
        return false;
      }
      const next = cdBase(base, cd[1] ?? "", logger, home);
      if (next === null) return false;
      base = next;
      continue;
    }
    const search = searchCommand(segment.text, shell);
    if (!search) continue; // not a search: it neither navigates nor excuses one
    sawSearch = true;
    // `git -C dir grep …` searches dir: compose it onto this segment's base.
    let segBase = base;
    for (const directory of search.directories) {
      const next = cdBase(segBase, directory, logger, home);
      if (next === null) return false;
      segBase = next;
    }
    if (!exemptSegment(search, segBase, mapPaths, root, logger, home, shell, undefined, mapDirs)) return false;
  }
  return sawSearch;
}

/** `path.resolve` does not expand `~`, so `~/.ssh/config` would become `<checkout>/~/.ssh/config` and be
 *  called unresolvable. Only the shell's own forms are expanded; `~user` is left alone and stays
 *  fail-closed. Concatenates without `path.join` so `..` components after a symlink under `~` are
 *  not collapsed lexically before native `realpathSync.native` resolves the symlink. */
function expandHome(path: string, home: string | null): string {
  if (home === null) return path;
  if (path === "~") return home;
  return path.startsWith("~/") ? `${dirPrefix(home)}${path.slice(2)}` : path;
}

/** Whether a `~` in this command means the hook's home at all. Two shell forms break that identity,
 *  and neither is modelled: `cd "~"` does not expand a quoted tilde, and `HOME=$PWD; rg foo ~`
 *  re-points `~` at another directory mid-command. A wrong expansion would approve a different
 *  target than the one searched, so a command carrying either form expands nothing and fails closed. */
function shellExpandsTilde(command: string): boolean {
  return !/\bHOME=|["']~|~["']/.test(command);
}

/** Binaries that treat a lone `-` path operand as standard input in a pipeline stage. */
const STDIN_DASH_BINARIES = new Set(["rg", "grep", "egrep", "fgrep"]);
/** Shell expansion metacharacters that make a path's real targets unknowable statically
 *  (e.g. `../*` or `../$REPO` can expand into the checkout even when a literal path is missing or unindexed). */
const SHELL_META_RE = /[*?[\]$`{]/;
/** Any `..` path component: skipped in the missing-path fallback so lexical normalization
 *  can never hide a symlink traversal back into the checkout. */
const HAS_PARENT_REF_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;

/**
 * Whether a canonically resolved path targets files tracked by Trail:
 *  1. `resolvedPath` is `realRoot` or an ancestor of `realRoot` (searching it walks into the checkout), OR
 *  2. `resolvedPath` lies inside `realRoot` and matches `mapPaths` directly, or (when not a regular/non-dir
 *     file) is an ancestor directory of an entry in `mapPaths` (O(1) via cached `mapDirs` when provided).
 *
 * Every other resolved path (outside checkout, unindexed file/dir, or missing path inside checkout
 * with zero `mapPaths` entries at or beneath it) returns `false` and does not trigger the gate.
 */
export function targetsTrailMap(
  resolvedPath: string,
  realRoot: string,
  mapPaths: ReadonlySet<string>,
  options?: { mapDirs?: ReadonlySet<string>; isFile?: boolean },
): boolean {
  const target = resolve(resolvedPath);
  const canonicalRoot = resolve(realRoot);
  if (target === canonicalRoot || canonicalRoot.startsWith(dirPrefix(target))) return true;
  const rel = relative(canonicalRoot, target);
  if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) return false;
  const inside = rel.split(sep).join("/");
  if (mapPaths.has(inside)) return true;
  if (options?.isFile) return false;
  if (options?.mapDirs) return options.mapDirs.has(inside);
  const prefix = `${inside}/`;
  for (const mapped of mapPaths) {
    if (mapped.startsWith(prefix)) return true;
  }
  return false;
}

/** Resolve an ENOENT target by walking up to its nearest existing ancestor, resolving symlinks
 *  on that ancestor, and re-attaching the missing tail. Returns null on non-ENOENT errors or
 *  dangling symlinks so callers stay fail-closed. */
function resolveMissingPath(absolute: string): string | null {
  const tail: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      const ancestorReal = realpathSync.native(current);
      return tail.length > 0 ? join(ancestorReal, ...tail.reverse()) : ancestorReal;
    } catch (stepErr) {
      if ((stepErr as NodeJS.ErrnoException)?.code !== "ENOENT") return null;
      // realpathSync throws ENOENT for both absent paths and dangling symlinks; fail closed
      // if lstatSync succeeds so a dangling symlink targeting the checkout cannot slip through.
      try {
        lstatSync(current);
        return null;
      } catch (lstatErr) {
        if ((lstatErr as NodeJS.ErrnoException)?.code !== "ENOENT") return null;
      }
      const parent = dirname(current);
      if (parent === current) return null;
      tail.push(basename(current));
      current = parent;
    }
  }
}

/**
 * A search that only touches paths outside Trail's map cannot be answered by
 * Trail, so blocking it would force a pointless `trail_*` call. Every path operand
 * is resolved canonically (or via nearest existing ancestor on ENOENT) and tested
 * with `targetsTrailMap`: only operands hitting `realRoot`/an ancestor, a mapped
 * path (or directory above one), or statically unknowable syntax (unclosed quotes,
 * active shell expansions, `..` over missing paths, dangling symlinks, unquoted
 * quotes/escapes on missing paths, non-ENOENT errors) keep the gate armed.
 */
function exemptSegment(
  search: { binary: string; operands: SearchOperand[]; patternFromFlag: boolean; unclosedQuote: boolean; failClosed?: boolean },
  base: string,
  mapPaths: Set<string>,
  root: string,
  logger: Logger,
  home: string | null,
  shell: ShellKind = "bash",
  explicitPaths?: SearchOperand[],
  mapDirs?: ReadonlySet<string>,
): boolean {
  if (search.unclosedQuote || search.failClosed) {
    logger.debug("gate_search_unindexed", { path: "", allowed: false, reason: search.unclosedQuote ? "unclosed_quote" : "fail_closed", base });
    return false;
  }
  // `find` names a path first; a search with `-e`/`-f` has no positional pattern; otherwise the
  // first operand is the pattern.
  const positional = explicitPaths ?? (search.binary === "find" || search.patternFromFlag ? search.operands : search.operands.slice(1));
  // No path operand means the search runs in its BASE directory, which the caller has resolved.
  const paths: SearchOperand[] = positional.length ? positional : [{ value: ".", quote: null }];
  const verdict = (path: string, allowed: boolean, reason: string): boolean => {
    logger.debug("gate_search_unindexed", { path, allowed, reason, base });
    return allowed;
  };
  let realRoot = root;
  try { realRoot = realpathSync.native(root); } catch {}
  return paths.every(operand => {
    const path = operand.value;
    const expanded = expandHome(path, home);
    if (!expanded) return verdict(path, false, "unresolvable");
    // Reject active shell expansion syntax before touching the filesystem so unquoted globs
    // or double-quoted variable expansions cannot hide indexed matches behind an existing file.
    if (
      (operand.quote === null && SHELL_META_RE.test(expanded)) ||
      (operand.quote === '"' && /[$`]/.test(expanded))
    ) {
      return verdict(path, false, "shell_meta");
    }
    // Use native OS realpath(3) on the un-collapsed path so symlink-followed `..` (e.g.
    // `/tmp/ext/link-into-repo/../auth.ts`) resolves through the symlink rather than being
    // collapsed lexically by JavaScript realpathSync / path.resolve on Node 22.
    const rawTarget = isAbsolute(expanded) ? expanded : `${dirPrefix(base)}${expanded}`;
    let resolved: string | null = null;
    let isFile = false;
    try {
      const real = realpathSync.native(rawTarget);
      const info = statSync(real);
      resolved = real;
      isFile = !info.isDirectory();
    } catch (err) {
      // Unquoted quotes or (in bash) unquoted backslashes mean the shell will rewrite this
      // operand before invoking the search binary, so never grant a missing-path resolution.
      // `git grep` also treats absent operands as tree-ishes (`HEAD`, `main`) or magic
      // pathspecs (`:/src`, `:(top)src`), so keep missing `git grep` operands fail-closed.
      const hasUnquotedShellSyntax = operand.quote === null && (shell === "powershell" ? /["']/.test(expanded) : /[\\"']/.test(expanded));
      if (
        search.binary !== "git grep" &&
        (err as NodeJS.ErrnoException)?.code === "ENOENT" &&
        !expanded.startsWith("~") &&
        !SHELL_META_RE.test(expanded) &&
        !HAS_PARENT_REF_RE.test(expanded) &&
        !hasUnquotedShellSyntax
      ) {
        resolved = resolveMissingPath(resolve(base, expanded));
      }
    }
    if (resolved === null) return verdict(path, false, "unresolvable");
    const targeted = targetsTrailMap(resolved, realRoot, mapPaths, { mapDirs, isFile });
    return verdict(path, !targeted, targeted ? "targets_trail_map" : "outside_trail_map");
  });
}
function searchTool(event: any, logger: Logger = log): boolean {
  const tool = String(event?.toolName ?? event?.name ?? "").toLowerCase();
  if (["grep", "find", "glob", "search"].includes(tool)) return true;
  if (tool !== "bash" && tool !== "powershell") return false;
  const shell: ShellKind = tool === "powershell" ? "powershell" : "bash";
  let binary: string | null = null;
  // Walk sanitized top-level segments (heredoc bodies & comments stripped while keeping opener lines;
  // function definitions return null from searchCommand() without hiding subsequent top-level searches).
  for (const seg of commandSegments(event?.input?.command, logger, shell).segments) {
    const staged = searchCommand(seg.text, shell);
    if (!staged) continue;
    const rawPaths = staged.binary === "find" || staged.patternFromFlag ? staged.operands : staged.operands.slice(1);
    const hadExplicitStdinDash =
      STDIN_DASH_BINARIES.has(staged.binary) && rawPaths.some((op) => op.value === "-");
    const nonStdinPaths = STDIN_DASH_BINARIES.has(staged.binary)
      ? rawPaths.filter((op) => op.value !== "-")
      : rawPaths;
    if (
      !seg.pipelineStage ||
      staged.unclosedQuote ||
      staged.failClosed ||
      nonStdinPaths.length > 0 ||
      (!hadExplicitStdinDash && isFilesystemPipelineSearch(staged))
    ) {
      binary = staged.binary;
      break;
    }
  }
  // Diagnostics, not decoration: a search that slips past here is a gate miss, and
  // this line is the only way to tell a miss from a turn where nothing searched.
  logger.debug("gate_search_classified", { tool, binary });
  return binary !== null;
}
function trailGateReason(): string { return "[trail] Project navigation is blocked until Trail retrieval runs for this turn. Call trail_find_code (or trail_trace_calls/trail_file_api) and inspect the file:line pointers it returns. If Trail has no relevant result, retry the raw navigation."; }
function diagnostic(stderr: string): string { return text(stderr.split(/\r?\n/, 1)[0], 240) ?? "no diagnostic output"; }
async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, logger: Logger = log): Promise<T> {
  let timer: NodeJS.Timeout | undefined; let timedOut = false;
  logger.debug("retrieval_timeout_setup", { timeoutMs });
  try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => { timedOut = true; logger.warn("retrieval_timeout", { timeoutMs }); reject(new Error("automatic retrieval timed out")); }, timeoutMs); })]); }
  finally { if (timer) clearTimeout(timer); logger.debug("retrieval_timeout_cleanup", { timeoutMs, timedOut }); }
}
function buildLockPath(root: string, logger: Logger = log): string {
  // No map yet: the lock goes where the new map will land, so a first build does
  // not leave an empty `graft/` behind in a fresh checkout.
  return resolve(trailMapDir(root, logger) ?? join(root, ".trail", "cache"), ".graph/pi-build.lock");
}
export function acquireBuildLock(root: string, afterClaim?: () => void, logger: Logger = log): (() => void) | null {
  const lock = buildLockPath(root, logger);
  try { mkdirSync(dirname(lock), { recursive: true }); } catch { logger.warn("build_lock_unavailable", { root }); return null; }
  return acquireTokenFileLock(lock, { attempts: 2, afterClaim });
}
function trusted(ctx: any): boolean { return typeof ctx?.isProjectTrusted !== "function" || ctx.isProjectTrusted() === true; }
function relevant(ask: Ask): Hit[] { return (ask.hits ?? []).filter(hit => text(hit.pointer) && text(hit.title)).slice(0, 3); }
function pointerText(hits: Hit[]): string {
  return hits.map((hit, i) => {
    const snippet = text(hit.snippet, 140); const code = text(hit.code, 4_000);
    return ` ${i + 1}. ${text(hit.title)!}: ${text(hit.pointer)!}${snippet ? `\n    ${snippet.replace(/\s+/g, " ")}` : ""}${code ? `\n${code}` : ""}`;
  }).join("\n");
}
function blastHint(root: string, path: unknown, logger: Logger = log): string | null {
  const file = typeof path === "string" ? path : null;
  if (!file) return null;
  const cached = getCachedWiring(root, logger);
  if (!cached) return null;

  const ids = new Set<string>();
  const addIdsForPath = (p: string) => {
    const matched = cached.nodeIdsByPath.get(p);
    if (matched) for (const id of matched) ids.add(id);
  };
  addIdsForPath(file);
  for (let idx = file.indexOf("/"); idx !== -1; idx = file.indexOf("/", idx + 1)) {
    const suffix = file.slice(idx + 1);
    if (suffix) addIdsForPath(suffix);
  }
  if (ids.size === 0) return null;

  const candidateEdges: Array<{ edge: TrailEdge; index: number }> = [];
  for (const id of ids) {
    const incoming = cached.incomingEdgesByTarget.get(id);
    if (!incoming) continue;
    for (const item of incoming) {
      if (!ids.has(item.edge.source)) candidateEdges.push(item);
    }
  }
  if (candidateEdges.length === 0) return null;
  if (candidateEdges.length > 1) candidateEdges.sort((a, b) => a.index - b.index);

  const dependents = candidateEdges.slice(0, 8).map(({ edge }) => {
    const node = cached.nodesById.get(edge.source);
    return ` • ${edge.relation} ← ${node ? `${node.name} (${basename(node.path)})` : edge.source}`;
  });
  return `[trail] blast radius for ${basename(file)}, who depends on it:\n${dependents.join("\n")}`;
}
export function isEligibleTrailStartup(event: any, ctx: any): boolean { return event?.reason === "startup" && ctx?.mode !== "print" && ctx?.mode !== "json" && process.env.PI_SUBAGENT_CHILD !== "1" && !isPiOneshotInvocation(); }

/**
 * Enablement for `root`, inheriting the main checkout's setting when the
 * worktree has no settings file of its own (`.pi/` is gitignored, so a fresh
 * worktree would otherwise report "disabled" while the main checkout is on).
 *
 * The worktree's OWN `.pi` is checked directly: getSettingsPath() resolves to the
 * main checkout, so it cannot see a worktree-level `trail_enable: false`.
 */
export function trailEnabled(root: string, logger: Logger = log): boolean {
  const main = mainCheckoutRoot(root);
  if (main && resolve(main) !== resolve(root)) {
    // The worktree's own `.pi` is invisible to getSetting(), which resolves to the
    // main checkout, so a worktree-level kill switch has to be read directly.
    const own = findSettingsFile(join(root, ".pi"));
    const value = own ? parseSettingsFile(own).trail_enable : undefined;
    if (typeof value === "boolean") {
      logger.info("worktree_settings_source", { root, source: "worktree", path: own });
      return value;
    }
    logger.info("worktree_settings_source", { root, source: "main_checkout", main });
    return getSetting(main, "trail_enable");
  }
  logger.debug("worktree_settings_source", { root, source: "own", path: findSettingsFile(join(root, ".pi")) });
  return getSetting(root, "trail_enable");
}

export function createTrailIntegration(options: Options) {
  // Injectable so tests (fake ctx/session ids, /tmp roots) never write production
  // telemetry into ~/.pi/logs/trail, which is the G1-G3 measurement source for #978.
  const log = options.logger ?? createLogger("trail");
  const child = process.env.PI_SUBAGENT_CHILD === "1";
  const freshGate = () => ({ active: false, retrieved: false, inFlightTrail: 0, inFlightTrailIds: new Set<string>(), pointers: new Set<string>() });
  const state = { generation: 0, root: "", checkedCwd: "", store: "", dirtySignal: "", pendingChildDirty: null as string | null, pendingParentDirty: null as string | null, enabled: false, initPending: false, init: undefined as Promise<void> | undefined, toolsRegistered: false, events: undefined as ExtensionAPI["events"] | undefined, value: "stale" as TrailState, nodeCount: 0, tokenSavings: 0, trailReads: 0, sourceReads: 0, repoMapShown: false, dirty: false, buildAttempted: false, warmed: false, coldAttempts: 0, refresh: undefined as Promise<boolean> | undefined, mapPaths: new Set<string>(), mapDirs: new Set<string>(), deliveredHits: new Set<string>(), deliveredNotes: new Set<string>(), ctx: undefined as any, gate: freshGate() };
  const publishSavings = () => {
    if (child || !state.events) return;
    state.events.emit("pidash:trail-savings", { tokenSavings: state.tokenSavings });
    log.debug("savings_published", { tokenSavings: state.tokenSavings });
  };
  const setState = (value: TrailState) => {
    state.value = value;
    // Stale-ctx safety (reload crash postmortem, PR #950): the theme read
    // and slot write must never crash on a ctx invalidated by a mid-flight
    // reload — setSlot guards internally; the theme read needs its own guard.
    let theme: any;
    if (isLiveExtensionCtx(state.ctx)) {
      try { theme = state.ctx.ui.theme; } catch { theme = undefined; }
    }
    setSlot("trail", formatTrailFooter({ state: value, tokenSavings: state.tokenSavings }, theme), state.ctx);
    publishSavings();
  };
  const loadMapAsync = async (root: string, expectedGeneration?: number): Promise<CachedWiring | null> => {
    // One cached parse of wiring.json feeds all three: the node count, the indexed file
    // set, and the directory set. A directory counts as indexed when the map holds
    // any file beneath it, so `find src` cannot walk files the map already answers for.
    const cached = await getCachedWiringAsync(root, log);
    if (expectedGeneration !== undefined && (state.generation !== expectedGeneration || state.root !== root)) return cached;
    state.nodeCount = cached?.nodeCount ?? 0;
    state.mapPaths = cached?.mapPaths ?? new Set();
    state.mapDirs = cached?.mapDirs ?? new Set(["."]);
    log.debug("map_loaded", { root, nodes: state.nodeCount, indexed: state.mapPaths.size, dirs: state.mapDirs.size });
    return cached;
  };
  const addSavings = (amount: number) => { if (!amount) return; state.tokenSavings = state.store ? writeSavings(state.store, amount, log) : state.tokenSavings + amount; };
  const rawRun: TrailRun = options.run ?? (async (args, { cwd, timeoutMs }) => { try { const result = await exec("trail", args as string[], { cwd, timeout: timeoutMs ?? TIMEOUT_MS, maxBuffer: MAX_BUFFER, env: { ...process.env, DO_NOT_TRACK: "1", npm_config_offline: "true" } }); return { stdout: String(result.stdout).slice(0, MAX_BUFFER), stderr: String(result.stderr).slice(0, MAX_BUFFER), code: 0 }; } catch (error: any) { return { stdout: String(error?.stdout ?? "").slice(0, MAX_BUFFER), stderr: String(error?.stderr || error?.message || "").slice(0, MAX_BUFFER), code: Number(error?.code) || 1 }; } });
  const run: TrailRun = async (args, options) => {
    const started = Date.now();
    // Do not log ask arguments: they contain the user's prompt.
    log.info("subprocess_start", { command: args[0], argCount: args.length, cwd: options.cwd });
    const result = await rawRun(args, options);
    const timing = { command: args[0], argCount: args.length, code: result.code, elapsedMs: Date.now() - started, stdoutBytes: result.stdout.length, stderrBytes: result.stderr.length };
    if (result.code) log.warn("subprocess_end", timing); else log.info("subprocess_end", timing);
    return result;
  };
  const available = options.executable ?? (async () => (await run(["--version"], { cwd: state.root })).code === 0);
  // Map presence only: the old `check --json` probe cost ~12s at startup and
  // every query self-refreshes anyway. Async I/O avoids stalling NFS mounts.
  const graph = options.graph ?? (async (cwd: string): Promise<GraphStatus> => {
    const generation = state.generation;
    const cached = await loadMapAsync(cwd, generation);
    if (cached) return "fresh";
    const dir = await trailMapDirAsync(cwd, log);
    return (await pathExists(resolve(dir ?? join(cwd, "graft"), ".graph/wiring.json"))) ? "fresh" : "absent";
  });
  const matchesRoot = async (cwd: unknown): Promise<boolean> => {
    if (typeof cwd !== "string" || !cwd || !state.root) return false;
    if (cwd === state.checkedCwd || resolve(cwd) === state.root) return true;
    const resolved = (await tryResolveWorktreeRootAsync(cwd)) ?? cwd;
    return resolved === state.root;
  };
  const refresh = async (): Promise<boolean> => {
    if (child) return false;
    if (state.refresh) { log.info("refresh_join", { dirty: state.dirty }); return state.refresh; }
    const generation = state.generation;
    const root = state.root;
    const release = acquireBuildLock(root, undefined, log);
    if (!release) {
      // Degraded but recoverable: another process is building, so the map stays
      // stale for now. Warn so operators can tell it apart from a normal refresh.
      log.warn("refresh_locked", { root });
      state.dirty = true;
      log.info("graph_dirty", { source: "refresh_locked" });
      return false;
    }
    const started = Date.now();
    log.info("refresh_start", { root, dirty: state.dirty });
    setState(state.value === "stale" || state.nodeCount ? "stale" : "syncing");
    let pending!: Promise<boolean>;
    pending = (async () => {
      const result = await run(["build"], { cwd: root });
      if (state.generation !== generation || state.root !== root) {
        const nodeCount = (await getCachedWiringAsync(root, log))?.nodeCount ?? 0;
        log.info("refresh_end_stale", { root, ok: result.code === 0, nodes: nodeCount, elapsedMs: Date.now() - started });
        return false;
      }
      await loadMapAsync(root, generation);
      if (state.generation !== generation || state.root !== root) return false;
      state.dirty = result.code !== 0;
      if (!result.code) state.deliveredHits.clear();
      const dirtyDir = state.dirtySignal;
      if (!result.code && dirtyDir) {
        try {
          const signals = await fsPromises.readdir(dirtyDir);
          if (state.generation !== generation || state.root !== root) return false;
          await Promise.all(signals.map((signal) => fsPromises.unlink(join(dirtyDir, signal)).catch(() => {})));
        } catch {}
      }
      if (state.generation !== generation || state.root !== root) return false;
      setState(result.code === 0 ? "ready" : state.nodeCount ? "stale" : "failed");
      const outcome = { ok: result.code === 0, code: result.code, nodes: state.nodeCount, elapsedMs: Date.now() - started };
      if (result.code) log.warn("refresh_end", outcome); else log.info("refresh_end", outcome);
      return result.code === 0;
    })().finally(() => { release(); if (state.refresh === pending) state.refresh = undefined; });
    state.refresh = pending;
    return pending;
  };
  const markDirty = (source: string) => { state.deliveredHits.clear(); if (state.dirty) { log.debug("graph_dirty_repeat", { source }); return; } state.dirty = true; setState(state.value === "absent" || state.value === "failed" ? state.value : "stale"); log.info("graph_dirty", { source }); };
  const consumeDirtySignalsAsync = async (generation: number) => {
    if (child || !state.dirtySignal) return;
    const dirtyDir = state.dirtySignal;
    try {
      const signals = await fsPromises.readdir(dirtyDir);
      if (!signals.length || state.generation !== generation) return;
      markDirty("child");
      // A signal is a one-shot "a child edited": consume it here, otherwise every
      // prompt re-marks the map dirty (the footer never settles) and the signal
      // directory grows without bound.
      await Promise.all(signals.map((signal) => fsPromises.unlink(join(dirtyDir, signal)).catch(() => {})));
      log.info("child_dirty_consumed", { count: signals.length });
    } catch {}
  };
  const initSavingsAsync = async (ctx: any, root: string, generation: number): Promise<void> => {
    try {
      const store = await savingsStoreAsync(ctx, root, log);
      const dirtySignal = store ? `${store}.dirty` : "";
      if (dirtySignal) {
        await fsPromises.mkdir(dirtySignal, { recursive: true, mode: 0o700 });
        await fsPromises.chmod(dirtySignal, 0o700);
      }
      const restored = await readSavingsAsync(store);
      if (state.generation !== generation || state.root !== root || !state.enabled) return;
      const pendingDelta = state.tokenSavings;
      state.store = store;
      state.dirtySignal = dirtySignal;
      if (child && state.pendingChildDirty && dirtySignal) {
        const deferredTool = state.pendingChildDirty;
        state.pendingChildDirty = null;
        try {
          await fsPromises.writeFile(join(dirtySignal, `${process.pid}-${randomUUID()}`), deferredTool, { mode: 0o600, flag: "wx" });
          log.info("child_dirty_signaled", { tool: deferredTool, deferred: true });
        } catch (error: any) {
          log.warn("child_dirty_signal_failed", { code: error?.code, deferred: true });
        }
      }
      if (state.generation !== generation || state.root !== root || !state.enabled) return;
      if (pendingDelta > 0) {
        state.tokenSavings = store ? writeSavings(store, pendingDelta, log) : restored + pendingDelta;
        setState(state.value);
      } else if (restored > 0) {
        state.tokenSavings = restored;
        setState(state.value);
      }
    } catch (error: any) {
      if (state.generation !== generation || state.root !== root || !state.enabled) return;
      // Disable persistence on store failure without erasing in-memory savings already recorded.
      state.store = "";
      state.dirtySignal = "";
      log.warn("savings_restore_failed", { code: error?.code });
    }
  };
  const invalidate = (ctx: any, reason: string) => {
    state.generation++; state.ctx = ctx; state.enabled = false; state.initPending = false; state.init = undefined; state.value = "absent"; state.root = ""; state.checkedCwd = ""; state.store = ""; state.dirtySignal = ""; state.pendingChildDirty = null; state.pendingParentDirty = null; state.refresh = undefined; state.dirty = false; state.buildAttempted = false; state.warmed = false; state.coldAttempts = 0; state.nodeCount = 0; state.tokenSavings = 0; state.mapPaths = new Set(); state.mapDirs = new Set(["."]); state.deliveredHits.clear(); state.repoMapShown = false; state.gate = freshGate();
    // Trail does not apply here any more, so its rule and tools must not stay in the prompt.
    forgetPromptParts(ctx);
    clearSlot("trail", ctx); publishSavings(); log.info("session_invalidated", { reason });
  };
  const invoke = async (args: string[]) => {
    log.info("tool_invoke", { command: args[0], enabled: state.enabled, dirty: state.dirty, initPending: state.initPending });
    if (state.initPending) return "Trail is still initializing in the background; navigate the source directly or retry once synced.";
    const generation = state.generation;
    const root = state.root;
    const ctx = state.ctx;
    if (!state.enabled || !root || !trusted(ctx)) return "Trail is disabled or untrusted for this project.";
    if (!(await matchesRoot(ctx?.cwd))) return "Trail is disabled or untrusted for this project.";
    if (state.generation !== generation || state.root !== root || !state.enabled || !trusted(state.ctx)) {
      return "Trail is disabled or untrusted for this project.";
    }
    if (args[0] === "build") return await refresh() ? "Trail map rebuilt." : "Trail rebuild was skipped or failed; the existing map remains available when present.";
    let result = await run(args, { cwd: root });
    if (state.generation !== generation || state.root !== root) return "Trail session changed during command execution.";
    const sepIdx = args.indexOf("--");
    const scoped = args.indexOf("--in");
    if (result.code && scoped >= 0 && (sepIdx < 0 || scoped < sepIdx)) {
      const retry = [...args]; retry.splice(scoped, 2); log.info("scope_retry_root", { command: args[0] });
      result = await run(retry, { cwd: root });
      if (state.generation !== generation || state.root !== root) return "Trail session changed during command execution.";
    }
    if (result.code) return `Trail ${args[0]} failed: ${diagnostic(result.stderr)}`;
    await loadMapAsync(root, generation);
    if (state.generation === generation && state.root === root) {
      state.dirty = false;
      setState("ready");
    }
    return result.stdout.slice(0, MAX_BUFFER);
  };
  /**
   * Inject the durable map-first rule into `promptOptions.promptGuidelines`
   * (cache-stable across turns) and deliver per-turn hits or status notes in a
   * non-displayed turn message so `systemPromptOptions.sections` stays
   * byte-identical across turns (#1685).
   * Returns a replacement system prompt when structured options are unavailable
   * (an extension forced the prompt), so the guidance is never silently dropped.
   */
  const inject = (
    event: any,
    hits: Hit[],
    note?: string,
    opts?: { includeMapRule?: boolean },
  ): { systemPrompt: string } | { message: { customType: "trail-turn-context"; content: string; display: false; details: Record<string, string[]> } } | undefined => {
    const includeMapRule = opts?.includeMapRule !== false;
    const section = hits.length ? `Starting points for this task (from the Trail code map):\n${pointerText(hits)}` : note;
    const promptOptions = event?.systemPromptOptions;
    // Once a session carries the rule it keeps it (#2089).
    const withMapRule = includeMapRule || promptHas(state.ctx, "rule");
    if (withMapRule) keepInPrompt(state.ctx, "rule");
    // A forced prompt replaces the whole system prompt, so the structured options
    // are dropped by Pi: the guidance has to be appended to that string instead.
    if (!promptOptions || promptOptions.forceSystemPrompt !== undefined) {
      const guidance = [withMapRule ? MAP_RULE : undefined, section].filter(Boolean).join("\n\n");
      if (!guidance) return undefined;
      const base = typeof event?.systemPrompt === "string" ? event.systemPrompt : "";
      log.warn("injection_mode", { mode: "system_prompt", hits: hits.length, section: Boolean(section), includeMapRule: withMapRule });
      return { systemPrompt: base ? `${base}\n\n${guidance}` : guidance };
    }
    if (withMapRule) {
      const add = (list: string[] | undefined, rule: string) => (list ?? []).includes(rule) ? [...(list ?? [])] : [...(list ?? []), rule];
      promptOptions.promptGuidelines = add(promptOptions.promptGuidelines, MAP_RULE);
    }
    if (hits.length) {
      // Omit hits already delivered in this session (since last edit or
      // compaction) so recurring Trail pointers do not pile up in history.
      const hitKey = (hit: Hit) => deliveryKey(pointerText([hit]));
      const freshHits = hits.filter(hit => !state.deliveredHits.has(hitKey(hit)));
      if (!freshHits.length) {
        log.debug("injection_mode", { mode: "structured", hits: hits.length, section: false, deduped: true });
        return undefined;
      }
      const keys = freshHits.map(hitKey);
      for (const key of keys) state.deliveredHits.add(key);
      const freshSection = `Starting points for this task (from the Trail code map):\n${pointerText(freshHits)}`;
      log.debug("injection_mode", { mode: "structured", hits: freshHits.length, section: true, deduped: freshHits.length < hits.length });
      return {
        message: {
          customType: "trail-turn-context",
          content: freshSection,
          display: false,
          details: { hits: keys },
        },
      };
    }
    // One note per outage: it stays in context until retrieval works again.
    const noteKey = note ? deliveryKey(note) : "";
    const noteRepeated = Boolean(note) && state.deliveredNotes.has(noteKey);
    log.debug("injection_mode", { mode: "structured", hits: 0, section: Boolean(note), deduped: noteRepeated });
    if (note && !noteRepeated) {
      state.deliveredNotes.add(noteKey);
      return {
        message: {
          customType: "trail-turn-context",
          content: note,
          display: false,
          details: {},
        },
      };
    }
    return undefined;
  };
  /** Rebuild what was delivered from the messages still in context (reload, resume, `/tree`). */
  const restoreDelivered = (ctx: any) => {
    // Failure notes are not restored: the transcript does not show whether retrieval recovered since.
    state.deliveredHits.clear(); state.deliveredNotes.clear();
    for (const message of visibleMessages(ctx)) {
      if (message.role === "toolResult" && !message.isError && (message.toolName === "edit" || message.toolName === "write")) {
        state.deliveredHits.clear();
      } else if (message.role === "custom" && message.customType === "trail-turn-context") {
        for (const key of deliveredKeys(message, "hits")) state.deliveredHits.add(key);
      }
    }
    log.debug("delivered_restored", { hits: state.deliveredHits.size });
  };
  const register = (pi: ExtensionAPI) => {
    if (!options.enabled) return;
    state.events = pi.events;
    const registerTools = (): string[] => {
      if (state.toolsRegistered) return [];
      state.toolsRegistered = true;
      const registered: string[] = [];
      const tool = (name: string, description: string, parameters: any, args: (params: any) => string[] | null, special?: (params: any) => Promise<string> | string | null, annotations: ToolAnnotations = READ_ONLY_LOCAL_ANNOTATIONS) => { registered.push(name); pi.registerTool({ name, label: name.replace("trail_", "Trail ").replace(/_/g, " "), description, exposure: "codemode", namespace: TOOL_NAMESPACES.trail, annotations, parameters, async execute(_id, params) { const specialResult = special ? await special(params) : null; const command = specialResult ? null : args(params); return { content: [{ type: "text" as const, text: specialResult ?? (command ? await invoke(command) : "Invalid input: use an existing project-relative path.") }], details: {} }; } }); };
      tool("trail_find_code", "Find compact ranked code references in the local Trail graph.", Type.Object({ query: Type.String(), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })), path: Type.Optional(Type.String()) }), p => { const q = text(p.query), file = p.path === undefined ? undefined : projectPath(state.root, p.path); return q && (p.path === undefined || file) ? ["ask", "--limit", String(p.limit ?? 8), ...(file ? ["--in", file] : []), "--", q, "."] : null; });
      tool("trail_find_all", "Search indexed project files.", Type.Object({ pattern: Type.String(), path: Type.Optional(Type.String()), fixed: Type.Optional(Type.Boolean()) }), p => { const pattern = text(p.pattern), file = p.path === undefined ? undefined : projectPath(state.root, p.path); return pattern && (p.path === undefined || file) ? ["grep", ...(p.fixed ? ["--fixed"] : []), ...(file ? ["--in", file] : []), "--", pattern] : null; });
      tool("trail_file_api", "Get a signatures-only API view for a project file.", Type.Object({ path: Type.String() }), p => { const file = projectPath(state.root, p.path); return file ? ["skeleton", "--", file] : null; });
      tool("trail_trace_calls", "Trace callers or callees of a symbol.", Type.Object({ symbol: Type.String(), direction: Type.Optional(Type.Union([Type.Literal("in"), Type.Literal("out")])), depth: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })) }), p => { const symbol = text(p.symbol); return symbol ? ["callers", "--direction", p.direction ?? "in", "--depth", String(p.depth ?? 1), "--", symbol] : null; });
      // The overview is a one-per-session orientation aid: ~6,900 repo_map calls
      // vs ~237 find_code calls (issue #978), so after the first one we redirect
      // instead of running the CLI again.
      tool("trail_repo_map", "Show a compact graph-based repository map.", Type.Object({ max_dirs: Type.Optional(Type.Integer({ minimum: 1, maximum: 30 })) }), p => ["map", "--max-dirs", String(p.max_dirs ?? 16)], () => { if (state.initPending || !state.enabled || !state.root || !trusted(state.ctx)) return null; if (!state.repoMapShown) { state.repoMapShown = true; return null; } log.info("repo_map_capped", { root: state.root }); return "[trail] The repository map was already shown in this session. Use trail_find_code to search for the concept you need instead of re-orienting."; });
      if (!child) { tool("trail_refresh", "Rebuild the local Trail graph.", Type.Object({}), () => ["build"], undefined, { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }); tool("trail_blast_radius", "Find dependencies affected by the local diff.", Type.Object({ depth: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })) }), p => ["blast", "--depth", String(p.depth ?? 2)]); }
      return registered;
    };
    const registerAndActivateTools = (): void => {
      const registeredNames = registerTools();
      // Activate only newly registered trail_* tools in fallback mode so
      // unrelated tools disabled at runtime are never re-enabled (#1749).
      if (registeredNames.length > 0) activateLateFallbackTools(pi, registeredNames);
    };
    const trailToolReachable = (): boolean => {
      if (!state.toolsRegistered) return false;
      if (typeof pi.getActiveTools !== "function") return true;
      const active = pi.getActiveTools();
      if (!Array.isArray(active)) return true;
      return active.includes("codemode") || active.includes("tool_search") || active.some((name) => name.startsWith("trail_"));
    };
    pi.on("session_start", (event: any, ctx: any) => {
      state.ctx = ctx; log.info("session_start_enter", { reason: event?.reason, mode: ctx?.mode, trusted: trusted(ctx) });
      if (!trusted(ctx)) { invalidate(ctx, "untrusted"); log.info("session_start_exit", { decision: "untrusted" }); return; }
      const enabled = options.setting?.(ctx.cwd, log) ?? options.enabled;
      if (!enabled) { invalidate(ctx, "disabled"); log.info("session_start_exit", { decision: "disabled" }); return; }
      // Print/json/oneshot startups and subagent children have no interactive TUI
      // to unblock and often run a single turn immediately after session_start;
      // interactive sessions return immediately while probing in the background (#1749).
      const interactive = !child && ctx?.mode !== "print" && ctx?.mode !== "json" && !isPiOneshotInvocation();
      const probe = !child && (isEligibleTrailStartup(event, ctx) || ["new", "reload", "resume", "fork"].includes(event?.reason));
      const generation = ++state.generation;
      state.refresh = undefined; state.dirty = false; state.buildAttempted = false; state.warmed = false; state.coldAttempts = 0;
      state.root = ""; state.checkedCwd = ""; state.store = ""; state.dirtySignal = ""; state.pendingChildDirty = null; state.pendingParentDirty = null; state.tokenSavings = 0;
      state.nodeCount = 0; state.mapPaths = new Set(); state.mapDirs = new Set(["."]);
      restoreDelivered(ctx); state.repoMapShown = false; state.gate = freshGate();
      state.trailReads = 0; state.sourceReads = 0; state.enabled = false; state.initPending = true;
      // Provisional state while background startup runs so Pi's TUI is immediately
      // interactive even on slow filesystems (NFS) without flashing error-red (#1749).
      setState("syncing");
      // The session's prompt already lists the tools. Until startup finishes, they say so.
      if (promptHas(ctx, "tools")) registerAndActivateTools();
      const stale = () => state.generation !== generation;
      let initPromise!: Promise<void>;
      initPromise = (async () => {
        try {
          // Check for a worktree BEFORE anything goes live (non-blocking async when
          // not injected by tests) so plain directories never arm the integration.
          let wt: string | null;
          if (options.worktree) {
            const raw = options.worktree(ctx.cwd);
            wt = isPromiseLike(raw) ? await raw : raw;
          } else {
            wt = await tryResolveWorktreeRootAsync(ctx.cwd);
          }
          if (stale()) { log.info("session_start_cancelled", { stage: "worktree" }); return; }
          if (!wt) {
            state.initPending = false;
            invalidate(ctx, "not_a_worktree");
            setState("absent");
            log.info("session_start_exit", { decision: "not_a_worktree", cwd: ctx.cwd });
            return;
          }
          const root = options.worktree
            ? (wt === ctx.cwd ? wt : ((await tryResolveWorktreeRootAsync(ctx.cwd)) ?? ctx.cwd))
            : wt;
          if (stale()) { log.info("session_start_cancelled", { stage: "root" }); return; }
          state.root = root; state.checkedCwd = ctx.cwd;
          // The binary is the real gate: missing -> failed, no tools registered.
          if (probe) {
            const executable = await available();
            if (stale() || state.root !== root) { log.info("session_start_cancelled", { stage: "executable" }); return; }
            if (!executable) {
              state.initPending = false; state.enabled = false; setState("failed");
              forgetPromptParts(ctx);
              log.info("session_start_exit", { decision: "unavailable" });
              return;
            }
          }
          state.enabled = true;
          registerAndActivateTools();
          keepInPrompt(ctx, "tools");
          // Run savings restore and map warm-up concurrently with graph status so
          // slow NFS I/O never stalls tool registration or TUI readiness.
          const savingsPromise = initSavingsAsync(ctx, root, generation);
          const mapWarm = options.graph ? loadMapAsync(root, generation) : undefined;
          const status = await graph(root);
          if (stale() || state.root !== root) { log.info("session_start_cancelled", { stage: "graph" }); return; }
          state.initPending = false;
          // Never cold-build here: the first `trail ask` seeds a worktree from the
          // main checkout and repairs the branch diff by itself.
          setState(status === "fresh" ? "ready" : "absent");
          if (!child && state.pendingParentDirty) {
            const deferredSource = state.pendingParentDirty;
            state.pendingParentDirty = null;
            markDirty(deferredSource);
          }
          await Promise.all([savingsPromise, mapWarm]);
          if (stale() || state.root !== root) return;
          const mapDir = await trailMapDirAsync(root, log);
          if (stale() || state.root !== root) return;
          log.info("session_start_exit", { decision: status, probe, nodes: state.nodeCount, map: mapDir });
        } catch (error: any) {
          if (stale()) return;
          state.initPending = false; state.enabled = false; setState("failed");
          forgetPromptParts(ctx);
          log.error("session_start_failed", error instanceof Error ? error : new Error(String(error)));
        }
      })().finally(() => {
        if (!stale()) state.initPending = false;
        if (state.init === initPromise) state.init = undefined;
      });
      state.init = initPromise;
      if (!interactive) return initPromise;
    });
    pi.on("tool_call", (event: any) => {
      if (!state.enabled || !["ready", "stale"].includes(state.value) || !state.gate.active || state.gate.retrieved || !trailToolReachable()) return;
      const tool = String(event?.toolName ?? event?.name ?? "").toLowerCase();
      if (tool.startsWith("trail_")) {
        const callId = typeof event?.toolCallId === "string" && event.toolCallId ? event.toolCallId : null;
        if (callId) state.gate.inFlightTrailIds.add(callId);
        state.gate.inFlightTrail++;
        log.debug("gate_trail_in_flight", { tool, inFlightTrail: state.gate.inFlightTrail });
        return;
      }
      if (state.gate.inFlightTrail > 0) {
        log.debug("gate_allowed", { tool, pathClass: "trail_in_flight", inFlightTrail: state.gate.inFlightTrail });
        return;
      }
      if (tool === "read") {
        const path = repoRelative(state.root, event?.input?.path);
        const injected = path ? [...state.gate.pointers].some(pointer => samePath(path, pointer)) : false;
        // Only indexed code files are gated: package.json, docs, lockfiles, .pi/**
        // and every other unindexed path must never be blocked.
        const indexed = path ? state.mapPaths.has(path) : false;
        if (injected || !indexed) { log.debug("gate_allowed", { tool, path, pathClass: injected ? "injected_pointer" : "unindexed" }); return; }
        log.info("gate_blocked", { tool, path, pathClass: "indexed" });
        return { block: true, reason: trailGateReason() };
      }
      if (!searchTool(event, log)) return;
      if ((tool === "bash" || tool === "powershell") && unindexedSearch(event?.input?.command, state.mapPaths, state.root, log, tool === "powershell" ? "powershell" : "bash", state.mapDirs)) {
        log.debug("gate_allowed", { tool, pathClass: "unindexed_search" });
        return;
      }
      // Same exemption for the dedicated search tools: searching a file the map
      // never indexed (package.json, a doc) is not blind navigation, and neither is
      // a directory the map holds nothing beneath.
      const toolPath = tool === "grep" || tool === "find" ? repoRelative(state.root, event?.input?.path) : null;
      if (toolPath && !state.mapPaths.has(toolPath) && !state.mapDirs.has(toolPath)) {
        log.debug("gate_allowed", { tool, path: toolPath, pathClass: "unindexed_search" });
        return;
      }
      log.info("gate_blocked", { tool, pathClass: "search" });
      return { block: true, reason: trailGateReason() };
    });
    pi.on("tool_result", (event: any, ctx: any) => {
      state.ctx = ctx;
      const tool = String(event?.toolName ?? event?.name ?? "").toLowerCase();
      if (tool.startsWith("trail_")) {
        const callId = typeof event?.toolCallId === "string" && event.toolCallId ? event.toolCallId : null;
        if (callId) {
          if (state.gate.inFlightTrailIds.delete(callId)) {
            if (state.gate.inFlightTrail > 0) state.gate.inFlightTrail--;
            log.debug("gate_trail_settled", { tool, isError: Boolean(event.isError), inFlightTrail: state.gate.inFlightTrail });
            if (!event.isError) {
              state.gate.retrieved = true; state.gate.active = false; state.gate.inFlightTrail = 0; state.gate.inFlightTrailIds.clear();
              log.info("gate_satisfied", { by: "tool", tool });
            }
          } else {
            log.debug("gate_trail_stale_result", { tool, callId, isError: Boolean(event.isError) });
          }
        } else {
          if (state.gate.inFlightTrail > 0) {
            state.gate.inFlightTrail--;
            log.debug("gate_trail_settled", { tool, isError: Boolean(event.isError), inFlightTrail: state.gate.inFlightTrail });
          }
          if (!event.isError) {
            state.gate.retrieved = true; state.gate.active = false; state.gate.inFlightTrail = 0; state.gate.inFlightTrailIds.clear();
            log.info("gate_satisfied", { by: "tool", tool });
          }
        }
      }
      const injectedRead = tool === "read" && !event.isError && (() => { const path = repoRelative(state.root, event?.input?.path); return Boolean(path && [...state.gate.pointers].some(pointer => samePath(path, pointer))); })();
      if (injectedRead) {
        state.gate.retrieved = true; state.gate.active = false; state.gate.inFlightTrail = 0; state.gate.inFlightTrailIds.clear();
        log.info("gate_satisfied", { by: "auto_pointer_read", tool });
      }
      const kind = !event.isError ? classifyToolUse(event.toolName, event.input) : null;
      const savings = !event.isError ? savedTokens(toolText(event.content), log) : 0;
      if (kind === "trail") state.trailReads++; else if (kind === "source") state.sourceReads++;
      addSavings(savings);
      if (kind || savings) { setState(state.dirty ? "stale" : state.value === "absent" || state.value === "failed" ? state.value : "ready"); log.info("session_metric", { tool: event.toolName, kind, savings, trailReads: state.trailReads, sourceReads: state.sourceReads, tokenSavings: state.tokenSavings }); }
      const isWriteOrEdit = !event.isError && ["write", "edit"].includes(event.toolName);
      if (child && isWriteOrEdit) {
        state.deliveredHits.clear();
        if (state.initPending || (state.enabled && !state.dirtySignal)) {
          state.pendingChildDirty = event.toolName;
          log.debug("child_dirty_deferred", { tool: event.toolName, initPending: state.initPending });
          return;
        }
        if (!state.enabled) return;
        try { writeFileSync(join(state.dirtySignal, `${process.pid}-${randomUUID()}`), event.toolName, { mode: 0o600, flag: "wx" }); log.info("child_dirty_signaled", { tool: event.toolName }); } catch (error: any) { log.warn("child_dirty_signal_failed", { code: error?.code }); }
        return;
      }
      if (!child && isWriteOrEdit && state.initPending) {
        state.deliveredHits.clear();
        state.pendingParentDirty = event.toolName;
        log.debug("parent_dirty_deferred", { tool: event.toolName });
        return;
      }
      const eligible = state.enabled && !state.initPending && isWriteOrEdit;
      log.info("tool_result", { tool: event.toolName, eligible, kind, savings }); if (!eligible) return;
      // No rebuild on agent_end any more; the dirty flag only drives the footer
      // (and the next query repairs the map itself).
      markDirty(event.toolName); const hint = blastHint(state.root, event.input?.path, log);
      return hint ? { content: [...(event.content ?? []), { type: "text", text: hint }] } : undefined;
    });
    pi.on("before_agent_start", async (event: any, ctx: any) => {
      const started = Date.now(); state.ctx = ctx; const { query, querySource } = promptQuery(event); const generation = state.generation; const root = state.root;
      state.gate = freshGate(); const gate = state.gate;
      const current = () => {
        const generationMatches = state.generation === generation; const rootMatches = state.root === root; const gateMatches = state.gate === gate;
        log.debug("retrieval_current", { generationMatches, rootMatches, gateMatches });
        return generationMatches && rootMatches && gateMatches;
      };
      const finish = (decision: string, extra = {}) => log.info("prompt_retrieval_exit", { decision, querySource, elapsedMs: Date.now() - started, ...extra });
      log.info("prompt_retrieval_enter", { enabled: state.enabled, trusted: trusted(ctx), dirty: state.dirty, initPending: state.initPending, refreshing: Boolean(state.refresh), querySource, queryLength: query?.length ?? 0 });
      if (!trusted(ctx)) { finish("disabled_or_untrusted"); return; }
      if (state.initPending || (state.enabled && (state.value === "syncing" || Boolean(state.refresh)))) {
        finish("syncing", { initPending: state.initPending, refreshing: Boolean(state.refresh) });
        return inject(event, [], SYNCING_NOTE, { includeMapRule: false });
      }
      if (!state.enabled || !state.root || !(await matchesRoot(ctx.cwd))) { finish("disabled_or_untrusted"); return; }
      if (!current()) return;
      const fsBudgetMs = options.interactiveTimeoutMs ?? INTERACTIVE_TIMEOUT_MS;
      const fsDeadline = started + fsBudgetMs;
      const fsRemaining = () => Math.max(1, fsDeadline - Date.now());
      try {
        const [, persistedSavings] = await withTimeout(
          Promise.all([consumeDirtySignalsAsync(generation), readSavingsAsync(state.store)]),
          fsRemaining(),
          log,
        );
        if (!current()) return;
        state.tokenSavings = Math.max(state.tokenSavings, persistedSavings); setState(state.value);
      } catch {
        if (!current()) return;
        log.warn("pre_retrieval_fs_timeout", { budgetMs: fsBudgetMs });
      }
      if (!["ready", "stale"].includes(state.value)) {
        let status: GraphStatus;
        try {
          status = await withTimeout(Promise.resolve(graph(root)), fsRemaining(), log);
        } catch {
          if (!current()) return;
          finish("graph_timeout");
          return inject(event, [], SYNCING_NOTE, { includeMapRule: false });
        }
        if (!current()) return;
        if (status === "fresh") setState("ready");
        else if (status === "stale") setState("stale");
        else {
          const main = mainCheckoutRoot(root);
          let mainHasMap = false;
          if (main) {
            try {
              mainHasMap = await withTimeout(mapOnDiskAsync(main, log), fsRemaining(), log);
            } catch {
              if (!current()) return;
              finish("graph_timeout");
              return inject(event, [], SYNCING_NOTE, { includeMapRule: false });
            }
            if (!current()) return;
          }
          // Only a real map seeds. A main checkout that is "on trail" but never
          // built has `.trail/cache` and nothing to copy, so fall through to the
          // bounded background build instead of staying mapless forever.
          if (main && mainHasMap) {
            // A worktree with no map of its own is seeded by the query from the
            // main checkout (a copy plus branch-diff repair, never a cold build).
            log.info("graph_seed_expected", { root, main });
          } else if (!child && query && substantive(query) && !state.buildAttempted) {
            if (!current()) return;
            // No map anywhere: build one once, in the background and under the
            // build lock, so the next prompt has a map. The turn itself fails
            // open — no gate, no blocking — and says the map is on its way.
            state.buildAttempted = true;
            void refresh().catch((error: any) => log.warn("graph_build_failed", { code: error?.code }));
            if (state.refresh) setState("syncing");
            log.info("graph_build_started", { root, refreshing: Boolean(state.refresh) });
            finish("graph_building");
            return inject(event, [], BUILD_NOTE);
          } else {
            finish("graph_absent");
            return inject(event, [], undefined, { includeMapRule: false });
          }
        }
      }
      if (!query || !substantive(query)) {
        const guidance = inject(event, []);
        finish("guidance_only_control_prompt");
        return guidance;
      }
      state.gate.active = true;
      // One shared budget: a fallback retry must not double the turn's deadline.
      // `warmed` only flips on a successful retrieval, so a cold attempt that
      // times out or fails keeps the cold ceiling; the attempt cap stops a
      // genuinely broken CLI from paying it forever.
      const cold = !state.warmed && state.coldAttempts < 2;
      if (cold) state.coldAttempts++;
      const budget = options.interactiveTimeoutMs ?? (cold ? (options.coldTimeoutMs ?? COLD_RETRIEVAL_TIMEOUT_MS) : INTERACTIVE_TIMEOUT_MS);
      log.debug("retrieval_budget", { cold, budgetMs: budget, attempt: state.coldAttempts });
      const deadline = started + budget;
      const remaining = () => Math.max(1, deadline - Date.now());
      type Attempt = { hits: Hit[]; failure?: { decision: string; note: string; diagnostic?: string } };
      /** One bounded retrieval attempt; null means the session changed under us. */
      const attempt = async (value: string): Promise<Attempt | null> => {
        if (options.retrieve) {
          const result = await withTimeout(options.retrieve(value, root), remaining(), log);
          if (!current()) return null;
          state.warmed = true;
          return { hits: result.pointers.map(pointer => ({ title: pointer, pointer })) };
        }
        // `--source` inlines the code, so a hit can be used without re-opening the file.
        // Place `--` after flags so prompts starting with `-` are never parsed as options (#1749).
        const result = await withTimeout(run(["ask", "--json", "-n", "3", "--source", "--", value, "."], { cwd: root, timeoutMs: remaining() }), remaining(), log);
        if (!current()) return null;
        if (result.code) { const reason = diagnostic(result.stderr); return { hits: [], failure: { decision: "ask_failed", diagnostic: reason, note: `[trail] Retrieval failed: ${reason}. Call trail_find_code (describe the concept, not an identifier) for the map answer; raw navigation is available if it returns nothing relevant.` } }; }
        const savings = savedTokens(result.stdout, log); addSavings(savings); setState(state.value);
        await withTimeout(loadMapAsync(root, generation), remaining(), log).catch(() => {
          log.warn("post_retrieval_map_timeout", { root });
        });
        if (!current()) return null;
        const ask = parseAsk(result.stdout);
        if (!ask) return { hits: [], failure: { decision: "invalid_ask_json", note: "[trail] Retrieval returned malformed output. Call trail_find_code (describe the concept, not an identifier) for the map answer; raw navigation is available if it returns nothing relevant." } };
        state.warmed = true;
        return { hits: relevant(ask) };
      };
      let hits: Hit[] = [];
      try {
        let result = await attempt(query);
        // A long prompt is searched through its clamped prefix, which can miss
        // where the actual request sits: retry once with the first sentence.
        if (result && !result.hits.length && !result.failure && query.length > QUERY_FALLBACK_CHARS && deadline > Date.now()) {
          const fallback = fallbackQuery(query);
          if (fallback && fallback !== query) {
            log.info("retrieval_fallback", { queryLength: query.length, fallbackLength: fallback.length });
            result = await attempt(fallback);
          }
        }
        if (!result) return;
        if (result.failure) { state.gate.active = false; finish(result.failure.decision, result.failure.diagnostic ? { diagnostic: result.failure.diagnostic } : {}); return inject(event, [], result.failure.note); }
        hits = result.hits;
        state.deliveredNotes.clear();
      } catch (error: any) { if (!current()) return; state.gate.active = false; finish("ask_error"); return inject(event, [], `[trail] Retrieval failed: ${text(error?.message, 240) ?? "unknown error"}. Call trail_find_code (describe the concept, not an identifier) for the map answer; raw navigation is available if it returns nothing relevant.`); }
      // Still no map on disk (the seed found nothing, or this was never a
      // worktree): fail open rather than blocking navigation on a map we lack.
      if (!state.mapPaths.size) { state.gate.active = false; log.info("gate_skipped", { reason: "no_map" }); }
      if (!hits.length) {
        // Do NOT satisfy the gate here: the turn still has to reach the map
        // through a real trail_* call (issue #978: auto retrieval was satisfying
        // its own gate, so the block never fired).
        state.dirty = false; setState(state.nodeCount ? "ready" : "absent"); finish("guidance_only_no_relevant_hits"); return inject(event, []);
      }
      hits.forEach(hit => { const path = pointerPath(hit.pointer!); if (path) state.gate.pointers.add(path); });
      state.dirty = false; setState(state.nodeCount ? "ready" : "absent");
      finish("injected", { hits: hits.length });
      return inject(event, hits);
    });
    pi.on("agent_end", () => {
      if (state.gate.inFlightTrail > 0 || state.gate.inFlightTrailIds.size > 0) {
        log.debug("gate_in_flight_reset", { inFlightTrail: state.gate.inFlightTrail, inFlightTrailIds: state.gate.inFlightTrailIds.size });
        state.gate.inFlightTrail = 0;
        state.gate.inFlightTrailIds.clear();
      }
    });
    pi.on("session_tree", (_event: any, ctx: any) => restoreDelivered(ctx));
    pi.on("session_compact", () => {
      state.deliveredHits.clear(); state.deliveredNotes.clear();
      log.debug("session_compact_cleared_delivered_hits");
    });
    pi.on("session_shutdown", (event: any) => {
      // A reload keeps the session, and with it the rule and tools already in its prompt.
      if (event?.reason !== "reload") forgetPromptParts(state.ctx);
      log.info("session_shutdown", { state: state.value, dirty: state.dirty, trailReads: state.trailReads, sourceReads: state.sourceReads, tokenSavings: state.tokenSavings });
      // Bump the generation so an in-flight startup init or refresh continuation
      // (resolving across a reload/quit) aborts instead of mutating state and
      // touching the now-stale ctx (reload crash postmortem, PR #950; #1749).
      state.generation++;
      state.enabled = false;
      state.value = "absent";
      state.initPending = false;
      state.init = undefined;
      state.refresh = undefined;
      state.pendingChildDirty = null;
      state.pendingParentDirty = null;
      state.gate = freshGate();
      clearSlot("trail", state.ctx);
    });
  };
  const whenReady = async (): Promise<void> => {
    await state.init;
  };
  return { register, whenReady };
}
export function registerTrail(pi: ExtensionAPI): void { createTrailIntegration({ enabled: true, setting: trailEnabled }).register(pi); }
