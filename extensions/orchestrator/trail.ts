/** Local Trail-code integration: code-map tools, per-prompt retrieval. */
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { acquireTokenFileLock } from "../shared/file-lock.js";
import { unquotedSegments } from "./bash-policy.js";
import type { ExtensionAPI, ToolAnnotations } from "@earendil-works/pi-coding-agent";
import { READ_ONLY_LOCAL_ANNOTATIONS, TOOL_NAMESPACES } from "../shared/tool-namespaces.js";
import { Type } from "typebox";
import { createLogger, type Logger } from "../shared/logger.js";
import { isPiOneshotInvocation } from "../shared/oneshot.js";
import { isLiveExtensionCtx } from "../shared/live-ctx.js";
import { isReportOnlyRun } from "../shared/system-note.js";
import { deliveredKeys, deliveryKey, visibleMessages } from "../shared/visible-context.js";
import { findSettingsFile, getSetting, parseSettingsFile } from "./project-settings.js";
import { clearSlot, setSlot } from "./status-bar.js";
import { activateLateFallbackTools } from "./codemode-activation.js";
import { mainCheckoutRoot, tryResolveWorktreeRootAsync } from "./utils.js";
import { formatCompactTotal } from "../shared/format-total.js";
import { tolerantArgs, wordsTo } from "../shared/tool-args.js";

const exec = promisify(execFile);
const log = createLogger("trail");
const TIMEOUT_MS = 45_000;
const MAX_BUFFER = 64 * 1024;
const MIN_PROMPT_CHARS = 12;
const QUERY_MAX_CHARS = 2_000;
const QUERY_FALLBACK_CHARS = 200;
// A lookup usually takes 1.2 to 2 seconds. One that is cut off costs the agent a turn to search itself.
const INTERACTIVE_TIMEOUT_MS = 4_000;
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
  const nodesById = new Map<string, TrailNode>();
  const nodeIdsByPath = new Map<string, string[]>();

  for (const node of graphNodes) {
    if (!node) continue;
    if (typeof node.id === "string") nodesById.set(node.id, node);
    if (typeof node.path === "string") {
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
    : graphNodes.filter((n) => typeof n?.path === "string").length;

  return {
    mtimeNs: st.mtimeNs,
    ctimeNs: st.ctimeNs,
    size: st.size,
    graph,
    nodeCount,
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
 * the previous command's stdout, so `cat log | grep x` counts as reading the log.
 */
function firstCommand(command: unknown, shell: "bash" | "powershell" = "bash"): string | null {
  const text = String(command ?? "").trim();
  // A DEFINITION runs nothing: `f() { rg foo src; }` only declares a body.
  if (/^(?:function\s|[A-Za-z_]\w*\s*\(\))/.test(text)) return null;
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
const MAP_RULE = "This project has a Trail code map. When you do not know where the code is, start with trail_find_code (describe the concept, not an identifier): it returns ranked file:line hits with source inlined. When you know the file or the exact text, read or grep it directly.";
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
const BUILD_NOTE = "[trail] This project has no code map yet. A bounded background `trail build` is starting now; trail_find_code (and the other trail_* tools) will return ranked file:line hits once it lands. Navigate the source directly for now.";
const SYNCING_NOTE = "[trail] Code map initialization/sync is still running in the background. Navigate the source directly for now.";
function isPromiseLike<T>(value: T | PromiseLike<T>): value is PromiseLike<T> {
  return value !== null && (typeof value === "object" || typeof value === "function") && typeof (value as PromiseLike<T>).then === "function";
}
/**
 * This turn's query, and where it came from. A task can start its run as a custom
 * message (`event.prompt` is undefined) and needs the same retrieval as a user prompt
 * (issue #978, G2); a message that only reports something has nothing to search for.
 */
function promptQuery(event: any): { query: string | null; querySource: "prompt" | "custom_message" | "report" | "none" } {
  const prompt = queryText(event?.prompt);
  if (prompt) return { query: prompt, querySource: "prompt" };
  if (event?.messageType !== "custom") return { query: null, querySource: "none" };
  if (isReportOnlyRun(event)) return { query: null, querySource: "report" };
  const content = event?.message?.content;
  const raw = typeof content === "string" ? content : Array.isArray(content) ? content.filter((part: any) => typeof part?.text === "string").map((part: any) => part.text).join(" ") : "";
  return { query: queryText(raw), querySource: "custom_message" };
}
function substantive(query: string): boolean { return query.length >= MIN_PROMPT_CHARS && !query.startsWith("/"); }
/** The CLI may print a note line ("refreshed the graph…", "tokens saved ≈ …") before the JSON. */
function parseAsk(stdout: string): Ask | null {
  const start = stdout.indexOf("{"); const end = stdout.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(stdout.slice(start, end + 1)) as Ask; } catch { return null; }
}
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
  const state = { generation: 0, root: "", checkedCwd: "", store: "", dirtySignal: "", pendingChildDirty: null as string | null, pendingParentDirty: null as string | null, enabled: false, initPending: false, init: undefined as Promise<void> | undefined, toolsRegistered: false, events: undefined as ExtensionAPI["events"] | undefined, value: "stale" as TrailState, nodeCount: 0, tokenSavings: 0, trailReads: 0, sourceReads: 0, repoMapShown: false, dirty: false, buildAttempted: false, warmed: false, coldAttempts: 0, refresh: undefined as Promise<boolean> | undefined, deliveredHits: new Set<string>(), deliveredNotes: new Set<string>(), ctx: undefined as any };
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
    log.debug("map_loaded", { root, nodes: state.nodeCount });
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
    state.generation++; state.ctx = ctx; state.enabled = false; state.initPending = false; state.init = undefined; state.value = "absent"; state.root = ""; state.checkedCwd = ""; state.store = ""; state.dirtySignal = ""; state.pendingChildDirty = null; state.pendingParentDirty = null; state.refresh = undefined; state.dirty = false; state.buildAttempted = false; state.warmed = false; state.coldAttempts = 0; state.nodeCount = 0; state.tokenSavings = 0; state.deliveredHits.clear(); state.repoMapShown = false;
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
      const tool = (name: string, description: string, parameters: any, args: (params: any) => string[] | null, special?: (params: any) => Promise<string> | string | null, annotations: ToolAnnotations = READ_ONLY_LOCAL_ANNOTATIONS, prepareArguments?: (args: unknown) => any) => { registered.push(name); pi.registerTool({ name, ...(prepareArguments ? { prepareArguments } : {}), label: name.replace("trail_", "Trail ").replace(/_/g, " "), description, exposure: "codemode", namespace: TOOL_NAMESPACES.trail, annotations, parameters, async execute(_id, params) { const specialResult = special ? await special(params) : null; const command = specialResult ? null : args(params); return { content: [{ type: "text" as const, text: specialResult ?? (command ? await invoke(command) : "Invalid input: use an existing project-relative path.") }], details: {} }; } }); };
      tool("trail_find_code", "Find compact ranked code references in the local Trail graph.", Type.Object({ query: Type.String(), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })), path: Type.Optional(Type.String()) }), p => { const q = text(p.query), file = p.path === undefined ? undefined : projectPath(state.root, p.path); return q && (p.path === undefined || file) ? ["ask", "--limit", String(p.limit ?? 8), ...(file ? ["--in", file] : []), "--", q, "."] : null; });
      tool("trail_find_all", "Search indexed project files.", Type.Object({ pattern: Type.String(), path: Type.Optional(Type.String()), fixed: Type.Optional(Type.Boolean()) }), p => { const pattern = text(p.pattern), file = p.path === undefined ? undefined : projectPath(state.root, p.path); return pattern && (p.path === undefined || file) ? ["grep", ...(p.fixed ? ["--fixed"] : []), ...(file ? ["--in", file] : []), "--", pattern] : null; });
      tool("trail_file_api", "Get a signatures-only API view for a project file.", Type.Object({ path: Type.String() }), p => { const file = projectPath(state.root, p.path); return file ? ["skeleton", "--", file] : null; });
      tool("trail_trace_calls", "Trace callers or callees of a symbol.", Type.Object({ symbol: Type.String(), direction: Type.Optional(Type.Union([Type.Literal("in"), Type.Literal("out")])), depth: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })) }), p => { const symbol = text(p.symbol); return symbol ? ["callers", "--direction", p.direction ?? "in", "--depth", String(p.depth ?? 1), "--", symbol] : null; }, undefined, undefined, tolerantArgs({ values: { direction: wordsTo({ callers: "in" }) } }));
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
      state.nodeCount = 0;
      restoreDelivered(ctx); state.repoMapShown = false;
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
          // The binary decides: missing -> failed, no tools registered.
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
    pi.on("tool_result", (event: any, ctx: any) => {
      state.ctx = ctx;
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

      const current = () => {
        const generationMatches = state.generation === generation; const rootMatches = state.root === root;
        log.debug("retrieval_current", { generationMatches, rootMatches });
        return generationMatches && rootMatches;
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
            // open and says the map is on its way.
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
        if (result.failure) { finish(result.failure.decision, result.failure.diagnostic ? { diagnostic: result.failure.diagnostic } : {}); return inject(event, [], result.failure.note); }
        hits = result.hits;
        state.deliveredNotes.clear();
      } catch (error: any) { if (!current()) return; finish("ask_error"); return inject(event, [], `[trail] Retrieval failed: ${text(error?.message, 240) ?? "unknown error"}. Call trail_find_code (describe the concept, not an identifier) for the map answer; raw navigation is available if it returns nothing relevant.`); }
      if (!hits.length) {
        state.dirty = false; setState(state.nodeCount ? "ready" : "absent"); finish("guidance_only_no_relevant_hits"); return inject(event, []);
      }
      state.dirty = false; setState(state.nodeCount ? "ready" : "absent");
      finish("injected", { hits: hits.length });
      return inject(event, hits);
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

      clearSlot("trail", state.ctx);
    });
  };
  const whenReady = async (): Promise<void> => {
    await state.init;
  };
  return { register, whenReady };
}
export function registerTrail(pi: ExtensionAPI): void { createTrailIntegration({ enabled: true, setting: trailEnabled }).register(pi); }
