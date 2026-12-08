/**
 * Opt-in compaction-aware SKILL.md frontmatter triggers (issue #1710).
 *
 * Reuses the lazy-injection and codemode tool-bubbling pattern from `rules.ts`:
 * - `trigger-keywords`: linear-time case-insensitive keyword/phrase match against user prompt (`before_agent_start`)
 * - `trigger-tools`: linear-time exact or `*` wildcard tool name match on `tool_call`/`tool_result` (incl. nested `codemode` calls)
 * - `trigger-bash`: whitespace-normalized command substring match against `bash` tool inputs
 * - `disable-model-invocation: true`: never auto-loaded (still participates in name precedence)
 * - Security boundaries: respects `ctx.isProjectTrusted()` (including symlinks resolving into
 *   an untrusted checkout), enforces `restricted_folders` via TOCTOU-safe fd identity verification,
 *   128 KB per-skill cap, combined delivery char budget, and path-traversal checks.
 * - Compaction-aware once-per-window delivery: `deliveredSkills` cleared on `session_start`,
 *   `session_compact`, `session_tree`, and non-reload `session_shutdown`.
 * - Explicit full `read` deduplication: top-level non-ranged, non-truncated `read` of a skill's
 *   `SKILL.md` (including `~` and `@` paths) marks it delivered for the window.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../shared/logger.js";
import { resolvePiAgentDir } from "../shared/pi-agent-dir.js";
import { resolveBridgeSessionKey } from "../shared/session-bridge.js";
import {
  expandHomePath,
  isPathInsideFolder,
  loadRestrictedFolders,
  matchRestrictedFolder,
} from "./restricted-folders.js";
import { realpathNearestExisting, resolveMainCheckoutRoot } from "./utils.js";

const log = createLogger("skill-triggers");

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PACKAGE_SKILLS_DIR = path.resolve(MODULE_DIR, "..", "..", "skills");

export const SKILL_MAX_BYTES = 128 * 1024;
export const MAX_AUTO_LOADED_SKILLS_CHARS = 64 * 1024;
export const MAX_SKILL_SCAN_DEPTH = 4;

const RAW_SKILL_CACHE_MAX = 256;
const SESSION_STATES_MAX = 32;
const INVALID_SKILL_NAME_RE = /[/\\\0<>"\r\n]/;
const SKIP_SCAN_DIRS = new Set([".git", "node_modules"]);
const IGNORE_FILENAMES = [".gitignore", ".ignore", ".fdignore"] as const;
const MUTATING_CACHE_TOOLS = new Set(["write", "edit", "multi_edit", "bash"]);
const READ_TRUNCATION_FOOTER_RE =
  /^(?:\[\d+ more lines in file\. Use offset=\d+[^\]]*\]|\[Showing lines \d+-\d+ of \d+[^\]]*\]|\[Output truncated[^\]]*\])$/;

export interface SkillTriggers {
  keywords: string[];
  tools: string[];
  bash: string[];
}

export interface ParsedSkillFrontmatter {
  name?: string;
  disableModelInvocation: boolean;
  triggers: SkillTriggers;
  body: string;
}

export interface TriggeredSkill {
  name: string;
  filePath: string;
  realFilePath: string;
  triggers: SkillTriggers;
  body: string;
}

export interface ExtraSkillCandidate {
  name?: string;
  filePath: string;
  baseDir?: string;
  scope?: "project" | "user" | "temporary";
}

export interface DiscoverSkillTriggersOptions {
  homeDir?: string;
  packageSkillsDir?: string;
  includeMainCheckout?: boolean;
  /** When false, project directories AND any link resolving into the project checkout are skipped. */
  includeProjectSkills?: boolean;
  /** Override restricted folders list (defaults to `loadRestrictedFolders(cwd)`). */
  restrictedFolders?: readonly string[];
  /** Additional skill files reported by Pi (e.g. from `pi.getCommands()`). */
  extraSkillCandidates?: readonly ExtraSkillCandidate[];
  /** Override max combined injected characters per delivery event (defaults to `MAX_AUTO_LOADED_SKILLS_CHARS`). */
  maxInjectedChars?: number;
}

interface PendingSkillIdentity {
  name: string;
  filePath: string;
  realFilePath: string;
}

interface CachedSkillParse {
  stamp: string;
  parsed: ParsedSkillFrontmatter;
}

interface SkillTriggersSessionState {
  cwd: string;
  deliveredSkills: Set<string>;
  /** Queued skill identities (never stale body snapshots) waiting for next before_agent_start fallback. */
  pendingSkills: Map<string, PendingSkillIdentity>;
  /** Queued skill identities keyed by parent/target toolCallId. */
  pendingSkillsByCallId: Map<string, PendingSkillIdentity[]>;
  /** Per-turn memoized catalog to avoid rescanning directories on every tool call. */
  turnCatalog: TriggeredSkill[] | null;
  turnCatalogTrusted: boolean;
}

const rawSkillParseCache = new Map<string, CachedSkillParse>();

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

/** Clear parsed SKILL.md stat cache (tests). */
export function clearSkillTriggersCache(): void {
  rawSkillParseCache.clear();
}

/**
 * Strip an unquoted YAML inline comment (`# ...` preceded by whitespace or at start).
 * Only enters quote mode at scalar/list-item boundaries so apostrophes inside plain
 * scalars (`don't deploy # note`) never suppress comment stripping, and honors YAML's
 * doubled-apostrophe escaping (`'don''t deploy'`) inside single-quoted scalars.
 */
function stripYamlInlineComment(raw: string): string {
  let quote: string | null = null;
  let atTokenStart = true;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote !== null) {
      if (quote === '"' && ch === "\\" && i + 1 < raw.length) {
        i += 1;
      } else if (quote === "'" && ch === "'" && raw[i + 1] === "'") {
        // YAML single-quoted escaped apostrophe (`''`)
        i += 1;
      } else if (ch === quote) {
        quote = null;
        atTokenStart = false;
      }
      continue;
    }

    if (atTokenStart && (ch === '"' || ch === "'")) {
      quote = ch;
      atTokenStart = false;
      continue;
    }

    if (ch === "#" && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trimEnd();
    }

    if (ch === "[" || ch === ",") {
      atTokenStart = true;
    } else if (!/\s/.test(ch)) {
      atTokenStart = false;
    }
  }
  return raw.trimEnd();
}

function stripYamlQuotes(value: string): string {
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try {
      const parsed = JSON.parse(value);
      if (typeof parsed === "string") return parsed;
    } catch {
      // Fallback for non-JSON double-quoted escapes
    }
    return value.slice(1, -1).replace(/\\(["\\])/g, "$1");
  }
  return value;
}

function splitTopLevelCommas(input: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: string | null = null;
  let bracketDepth = 0;
  let atTokenStart = true;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote !== null) {
      current += ch;
      if (quote === '"' && ch === "\\" && i + 1 < input.length) {
        current += input[++i];
      } else if (quote === "'" && ch === "'" && input[i + 1] === "'") {
        current += input[++i];
      } else if (ch === quote) {
        quote = null;
        atTokenStart = false;
      }
      continue;
    }
    if (atTokenStart && (ch === '"' || ch === "'")) {
      quote = ch;
      atTokenStart = false;
      current += ch;
    } else if (ch === "[") {
      bracketDepth += 1;
      atTokenStart = true;
      current += ch;
    } else if (ch === "]") {
      if (bracketDepth > 0) bracketDepth -= 1;
      atTokenStart = false;
      current += ch;
    } else if (ch === "," && bracketDepth === 0) {
      parts.push(current);
      current = "";
      atTokenStart = true;
    } else {
      if (!/\s/.test(ch)) atTokenStart = false;
      current += ch;
    }
  }
  if (current.length > 0) parts.push(current);
  return parts;
}

function dedupeNonEmpty(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function parseYamlStringList(raw: string | undefined): string[] {
  if (!raw) return [];
  const trimmed = stripYamlInlineComment(raw).trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return dedupeNonEmpty(parsed.map((item) => (typeof item === "string" ? item : String(item))));
      }
    } catch {
      // Fall back to YAML-style unquoted or single-quoted inline list
    }
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    return dedupeNonEmpty(
      splitTopLevelCommas(inner).map((part) => stripYamlQuotes(stripYamlInlineComment(part.trim()).trim())),
    );
  }
  return dedupeNonEmpty([stripYamlQuotes(trimmed)]);
}

function isValidSkillName(name: string): boolean {
  return name.length > 0 && name !== "." && name !== ".." && !INVALID_SKILL_NAME_RE.test(name);
}

/**
 * Parse SKILL.md YAML frontmatter for trigger metadata (`trigger-keywords`,
 * `trigger-tools`, `trigger-bash`), `disable-model-invocation`, optional `name`,
 * and stripped markdown body.
 *
 * Respects top-level YAML indentation (so indented multiline scalars never spoof
 * trigger keys), strips unquoted inline `# ...` YAML comments without breaking on
 * apostrophes, and unescapes YAML single-quoted `''` apostrophes.
 */
export function parseSkillFrontmatter(raw: string): ParsedSkillFrontmatter {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n([\s\S]*))?$/);
  if (!match) {
    return {
      disableModelInvocation: false,
      triggers: { keywords: [], tools: [], bash: [] },
      body: raw,
    };
  }

  const frontmatterText = match[1];
  const body = match[2] ?? "";
  const scalarAttrs: Record<string, string> = {};
  const listAttrs: Record<string, string[]> = {};

  let activeBlockListKey: string | null = null;
  let activeBlockListItems: string[] = [];

  const flushBlockList = (): void => {
    if (activeBlockListKey !== null) {
      if (activeBlockListItems.length > 0) {
        listAttrs[activeBlockListKey] = dedupeNonEmpty(activeBlockListItems);
      }
      activeBlockListKey = null;
      activeBlockListItems = [];
    }
  };

  for (const line of frontmatterText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    // Block list items may be indented or flush at column 0 under an active list key.
    if (activeBlockListKey !== null && /^-\s+/.test(trimmed)) {
      const rawItem = stripYamlInlineComment(trimmed.replace(/^-\s+/, "").trim()).trim();
      const item = stripYamlQuotes(rawItem).trim();
      if (item) activeBlockListItems.push(item);
      continue;
    }

    // Other indented lines belong to the active scalar (e.g. multiline description: |).
    if (/^[ \t]/.test(line)) {
      continue;
    }

    // Top-level YAML line (starts at column 0).
    flushBlockList();
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    const value = stripYamlInlineComment(line.slice(colon + 1).trim()).trim();
    if (!key) continue;

    if (value === "") {
      activeBlockListKey = key;
      activeBlockListItems = [];
    } else {
      scalarAttrs[key] = value;
    }
  }
  flushBlockList();

  const readList = (key: string): string[] => {
    if (listAttrs[key]) return listAttrs[key];
    return parseYamlStringList(scalarAttrs[key]);
  };

  const rawName = scalarAttrs.name ? stripYamlQuotes(scalarAttrs.name).trim() : "";
  const name = isValidSkillName(rawName) ? rawName : undefined;
  const rawDisable = scalarAttrs["disable-model-invocation"]
    ? stripYamlQuotes(scalarAttrs["disable-model-invocation"]).trim().toLowerCase()
    : "";
  const disableModelInvocation = rawDisable === "true";

  return {
    ...(name ? { name } : {}),
    disableModelInvocation,
    triggers: {
      keywords: readList("trigger-keywords"),
      tools: readList("trigger-tools"),
      bash: readList("trigger-bash"),
    },
    body,
  };
}

/** Return true if the skill defines at least one trigger rule. */
export function hasSkillTriggers(triggers: SkillTriggers): boolean {
  return triggers.keywords.length > 0 || triggers.tools.length > 0 || triggers.bash.length > 0;
}

function isAsciiAlnum(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 97 && code <= 122);
}

function isKeywordWildcardChar(ch: string | undefined): boolean {
  if (!ch) return false;
  return isAsciiAlnum(ch) || ch === "_" || ch === "-";
}

/**
 * Linear-time (O(n * k), zero-backtracking) case-insensitive keyword/phrase matcher.
 * Supports `*` wildcards over `[a-z0-9_-]*` while enforcing `[a-z0-9]` word boundaries
 * on alphanumeric start/end so e.g. `coms` matches `COMS`/`/coms`/`coms_send` without
 * matching `becomes`, and repository-defined multi-wildcard patterns cannot cause ReDoS.
 */
export function matchSkillKeyword(prompt: string, keyword: string): boolean {
  const collapsed = keyword.trim().replace(/\*+/g, "*").toLowerCase();
  if (!prompt || !collapsed) return false;
  const text = prompt.toLowerCase();
  const needLeft = isAsciiAlnum(collapsed[0]);
  const needRight = isAsciiAlnum(collapsed[collapsed.length - 1]);

  if (!collapsed.includes("*")) {
    let idx = text.indexOf(collapsed);
    while (idx !== -1) {
      const leftOk = !needLeft || !isAsciiAlnum(text[idx - 1]);
      const rightOk = !needRight || !isAsciiAlnum(text[idx + collapsed.length]);
      if (leftOk && rightOk) return true;
      idx = text.indexOf(collapsed, idx + 1);
    }
    return false;
  }

  const segments = collapsed.split("*");
  const first = segments[0];

  let positions = new Set<number>();
  if (first === "") {
    for (let i = 0; i <= text.length; i++) {
      if (i === 0 || !isKeywordWildcardChar(text[i - 1])) {
        positions.add(i);
      }
    }
  } else {
    let idx = text.indexOf(first);
    while (idx !== -1) {
      if (!needLeft || !isAsciiAlnum(text[idx - 1])) {
        positions.add(idx + first.length);
      }
      idx = text.indexOf(first, idx + 1);
    }
  }

  if (positions.size === 0) return false;

  for (let s = 1; s < segments.length; s++) {
    const seg = segments[s];
    const isLast = s === segments.length - 1;
    const nextPositions = new Set<number>();
    const visitedStarts = new Set<number>();

    for (const startPos of positions) {
      for (let cursor = startPos; cursor <= text.length; cursor++) {
        if (visitedStarts.has(cursor)) {
          break;
        }
        visitedStarts.add(cursor);

        if (seg === "") {
          if (isLast) return true;
          nextPositions.add(cursor);
        } else if (text.startsWith(seg, cursor)) {
          const endPos = cursor + seg.length;
          if (isLast) {
            if (!needRight || !isAsciiAlnum(text[endPos])) return true;
          } else {
            nextPositions.add(endPos);
          }
        }

        if (cursor < text.length && !isKeywordWildcardChar(text[cursor])) {
          break;
        }
      }
    }

    if (isLast) return false;
    positions = nextPositions;
    if (positions.size === 0) return false;
  }

  return positions.size > 0;
}

/**
 * Linear-time (O(n), zero-backtracking) tool name matcher supporting exact names
 * and `*` wildcards (e.g. `coms_*`, `TaskBulkCreate`).
 */
export function matchSkillTool(toolName: string, pattern: string): boolean {
  const pat = pattern.trim().replace(/\*+/g, "*");
  if (!toolName || !pat) return false;
  if (!pat.includes("*")) return toolName === pat;

  let ti = 0;
  let pi = 0;
  let starPi = -1;
  let starTi = 0;

  while (ti < toolName.length) {
    if (pi < pat.length && pat[pi] === toolName[ti]) {
      ti += 1;
      pi += 1;
    } else if (pi < pat.length && pat[pi] === "*") {
      starPi = pi;
      starTi = ti;
      pi += 1;
    } else if (starPi !== -1) {
      pi = starPi + 1;
      starTi += 1;
      ti = starTi;
    } else {
      return false;
    }
  }
  while (pi < pat.length && pat[pi] === "*") pi += 1;
  return pi === pat.length;
}

/** Whitespace-normalized substring match against a `bash` command string. */
export function matchSkillBash(command: string, pattern: string): boolean {
  const normPattern = pattern.replace(/\s+/g, " ").trim();
  if (!command || !normPattern) return false;
  const normCommand = command.replace(/\s+/g, " ");
  return normCommand.includes(normPattern);
}

/** Return true if a triggered skill matches a user prompt via `trigger-keywords`. */
export function matchSkillForPrompt(skill: Pick<TriggeredSkill, "triggers">, prompt: string): boolean {
  if (!prompt || skill.triggers.keywords.length === 0) return false;
  return skill.triggers.keywords.some((kw) => matchSkillKeyword(prompt, kw));
}

/** Return true if a triggered skill matches a tool call via `trigger-tools` or `trigger-bash`. */
export function matchSkillForTool(
  skill: Pick<TriggeredSkill, "triggers">,
  toolName: string,
  input?: Record<string, unknown>,
): boolean {
  if (!toolName) return false;
  if (skill.triggers.tools.length > 0 && skill.triggers.tools.some((pat) => matchSkillTool(toolName, pat))) {
    return true;
  }
  if (toolName === "bash" && skill.triggers.bash.length > 0 && typeof input?.command === "string") {
    return skill.triggers.bash.some((pat) => matchSkillBash(input.command as string, pat));
  }
  return false;
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function formatSingleAutoLoadedSkill(skill: TriggeredSkill): string {
  return `<auto_loaded_skill name="${escapeXmlAttr(skill.name)}" path="${escapeXmlAttr(skill.filePath)}">\n${skill.body}\n</auto_loaded_skill>`;
}

/** Format matched skills into `<auto_loaded_skill name="..." path="...">` blocks. */
export function formatAutoLoadedSkills(skills: readonly TriggeredSkill[]): string {
  return skills.map(formatSingleAutoLoadedSkill).join("\n\n");
}

/**
 * Select the prefix of matched skills whose combined formatted payload fits within
 * `maxChars`, preventing multi-skill injections from exhausting the context window.
 */
export function selectSkillsWithinBudget(
  skills: readonly TriggeredSkill[],
  maxChars: number,
): { selected: TriggeredSkill[]; skipped: TriggeredSkill[] } {
  if (maxChars <= 0) return { selected: [], skipped: [...skills] };
  const selected: TriggeredSkill[] = [];
  const skipped: TriggeredSkill[] = [];
  let usedChars = 0;

  for (const skill of skills) {
    const blockLen = formatSingleAutoLoadedSkill(skill).length + (selected.length > 0 ? 2 : 0);
    if (usedChars + blockLen > maxChars) {
      skipped.push(skill);
      continue;
    }
    selected.push(skill);
    usedChars += blockLen;
  }
  return { selected, skipped };
}

export type SafeSkillReadResult =
  | { kind: "ok"; content: string; realPath: string; stamp: string }
  | { kind: "restricted"; restrictedRoot: string }
  | { kind: "untrusted" }
  | { kind: "oversized"; bytes: number }
  | { kind: "unreadable" }
  | { kind: "missing" };

export interface SafeSkillReadOptions {
  cwd: string;
  homeDir?: string;
  restrictedFolders?: readonly string[];
  /** Canonical roots that must not be read when project trust is declined. */
  untrustedRoots?: readonly string[];
  maxBytes?: number;
}

function isInsideAnyRoot(canonicalFile: string, roots: readonly string[]): boolean {
  for (const root of roots) {
    if (isPathInsideFolder(canonicalFile, root)) return true;
  }
  return false;
}

const NONBLOCK_RDONLY_FLAGS =
  fs.constants.O_RDONLY | (typeof fs.constants.O_NONBLOCK === "number" ? fs.constants.O_NONBLOCK : 0);
const IGNORE_FILE_MAX_BYTES = 64 * 1024;
const READ_CHUNK_BYTES = 16 * 1024;

function readRegularFileFdBounded(
  fd: number,
  maxBytes: number,
): { kind: "ok"; content: string } | { kind: "oversized"; bytes: number } {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  const limit = maxBytes + 1;

  while (totalBytes < limit) {
    const remaining = limit - totalBytes;
    const chunkSize = Math.min(READ_CHUNK_BYTES, remaining);
    const buf = Buffer.allocUnsafe(chunkSize);
    const bytesRead = fs.readSync(fd, buf, 0, chunkSize, null);
    if (bytesRead <= 0) break;
    totalBytes += bytesRead;
    if (totalBytes > maxBytes) {
      return { kind: "oversized", bytes: totalBytes };
    }
    chunks.push(bytesRead === chunkSize ? buf : buf.subarray(0, bytesRead));
  }

  return { kind: "ok", content: Buffer.concat(chunks, totalBytes).toString("utf-8") };
}

/**
 * TOCTOU-safe, non-blocking, strictly size-bounded SKILL.md reader shared by
 * `discoverTriggeredSkills` and `/api/skills`:
 * 1. Pre-checks `restricted_folders` and untrusted project roots before opening.
 * 2. Opens the file descriptor once (`O_RDONLY | O_NONBLOCK` so named pipes never hang),
 *    verifies `fstatSync(fd)` is a regular file and within `maxBytes`.
 * 3. Re-resolves canonical `realpathSync` after opening, verifies `(dev, ino)` matches the
 *    opened descriptor (rejecting mid-read swaps/retargets), and re-checks `restricted_folders`
 *    and untrusted project roots on the verified canonical target.
 * 4. Reads in bounded chunks capped at `maxBytes` so a file growing after `fstatSync`
 *    cannot bypass the cap.
 */
export function readSkillFileSafely(
  filePath: string,
  opts: SafeSkillReadOptions,
): SafeSkillReadResult {
  const resolvedFile = path.resolve(filePath);
  const homeDir = opts.homeDir ?? os.homedir();
  const restrictedFolders = opts.restrictedFolders ?? [];
  const untrustedRoots = opts.untrustedRoots ?? [];
  const maxBytes = opts.maxBytes ?? SKILL_MAX_BYTES;

  if (restrictedFolders.length > 0) {
    const preRestricted = matchRestrictedFolder(resolvedFile, opts.cwd, restrictedFolders, false, homeDir);
    if (preRestricted) {
      return { kind: "restricted", restrictedRoot: preRestricted.restrictedRoot };
    }
  }
  if (untrustedRoots.length > 0) {
    const preReal = realpathNearestExisting(resolvedFile) ?? resolvedFile;
    if (isInsideAnyRoot(resolvedFile, untrustedRoots) || isInsideAnyRoot(preReal, untrustedRoots)) {
      return { kind: "untrusted" };
    }
  }

  let fd: number | null = null;
  try {
    fd = fs.openSync(resolvedFile, NONBLOCK_RDONLY_FLAGS);
    const fdStat = fs.fstatSync(fd, { bigint: true });
    if (!fdStat.isFile()) return { kind: "missing" };

    // Verify canonical pathname after open matches the opened file descriptor's (dev, ino).
    const canonicalAfter = fs.realpathSync(resolvedFile);
    const pathStat = fs.statSync(canonicalAfter, { bigint: true });
    if (pathStat.dev !== fdStat.dev || pathStat.ino !== fdStat.ino) {
      log.warn("skill_read_toctou_mismatch", { path: resolvedFile, canonicalAfter });
      return { kind: "unreadable" };
    }

    if (restrictedFolders.length > 0) {
      const postRestricted = matchRestrictedFolder(canonicalAfter, opts.cwd, restrictedFolders, false, homeDir);
      if (postRestricted) {
        return { kind: "restricted", restrictedRoot: postRestricted.restrictedRoot };
      }
    }
    if (untrustedRoots.length > 0 && isInsideAnyRoot(canonicalAfter, untrustedRoots)) {
      return { kind: "untrusted" };
    }

    const size = Number(fdStat.size);
    if (size > maxBytes) {
      return { kind: "oversized", bytes: size };
    }

    const bounded = readRegularFileFdBounded(fd, maxBytes);
    if (bounded.kind === "oversized") {
      return { kind: "oversized", bytes: bounded.bytes };
    }

    const stamp = `${fdStat.dev}:${fdStat.ino}:${fdStat.mtimeNs}:${fdStat.ctimeNs}:${fdStat.size}`;
    return { kind: "ok", content: bounded.content, realPath: canonicalAfter, stamp };
  } catch (e: any) {
    if (e?.code === "ENOENT" || e?.code === "ENOTDIR" || e?.code === "ENXIO") return { kind: "missing" };
    log.debug("skill_read_failed", { path: resolvedFile, error: String(e?.message ?? e).slice(0, 120) });
    return { kind: "unreadable" };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors
      }
    }
  }
}

function isContainedInsideRoot(rootDir: string, candidatePath: string): boolean {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedCandidate = path.resolve(candidatePath);
  const rel = path.relative(resolvedRoot, resolvedCandidate);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

interface IgnoreRule {
  negated: boolean;
  dirOnly: boolean;
  baseRel: string;
  pattern: string;
  hasSlash: boolean;
}

type IgnoreFileReadResult =
  | { kind: "ok"; content: string }
  | { kind: "missing" }
  | { kind: "blocked"; reason: string };

function readIgnoreFileNonBlocking(filePath: string): IgnoreFileReadResult {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, NONBLOCK_RDONLY_FLAGS);
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile()) return { kind: "blocked", reason: "not_regular_file" };
    if (Number(st.size) > IGNORE_FILE_MAX_BYTES) return { kind: "blocked", reason: "oversized" };
    const bounded = readRegularFileFdBounded(fd, IGNORE_FILE_MAX_BYTES);
    return bounded.kind === "ok"
      ? { kind: "ok", content: bounded.content }
      : { kind: "blocked", reason: "oversized" };
  } catch (e: any) {
    if (e?.code === "ENOENT" || e?.code === "ENOTDIR") return { kind: "missing" };
    return { kind: "blocked", reason: String(e?.code ?? e?.message ?? "read_error") };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors
      }
    }
  }
}

function loadIgnoreRulesForDir(
  dir: string,
  rootDir: string,
): { failClosed: boolean; rules: IgnoreRule[] } {
  const baseRel = path.relative(rootDir, dir).replace(/\\/g, "/");
  const rules: IgnoreRule[] = [];
  for (const ignoreFile of IGNORE_FILENAMES) {
    const fullIgnorePath = path.join(dir, ignoreFile);
    const res = readIgnoreFileNonBlocking(fullIgnorePath);
    if (res.kind === "missing") continue;
    if (res.kind === "blocked") {
      // Fail closed: an oversized, unreadable, or non-regular ignore file cannot be
      // evaluated safely, so skip this directory rather than loading ignored skills.
      log.warn("skill_dir_skipped_unusable_ignore_file", {
        path: fullIgnorePath,
        reason: res.reason,
      });
      return { failClosed: true, rules: [] };
    }
    for (const rawLine of res.content.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      let pat = trimmed;
      let negated = false;
      if (pat.startsWith("!")) {
        negated = true;
        pat = pat.slice(1);
      }
      if (!pat) continue;
      const dirOnly = pat.endsWith("/");
      if (dirOnly) pat = pat.replace(/\/+$/, "");
      const anchored = pat.startsWith("/");
      if (anchored) pat = pat.replace(/^\/+/, "");
      if (!pat) continue;
      rules.push({
        negated,
        dirOnly,
        baseRel,
        pattern: pat,
        hasSlash: anchored || pat.includes("/"),
      });
    }
  }
  return { failClosed: false, rules };
}

function isIgnoredByRules(relPosix: string, isDirectory: boolean, rules: readonly IgnoreRule[]): boolean {
  let ignored = false;
  for (const rule of rules) {
    if (rule.dirOnly && !isDirectory) continue;
    let targetRel = relPosix;
    if (rule.baseRel) {
      if (relPosix !== rule.baseRel && !relPosix.startsWith(`${rule.baseRel}/`)) continue;
      targetRel = relPosix.slice(rule.baseRel.length + 1);
    }
    if (!targetRel) continue;
    let matched = false;
    try {
      if (rule.hasSlash) {
        matched = path.posix.matchesGlob(targetRel, rule.pattern);
      } else {
        matched =
          path.posix.matchesGlob(path.posix.basename(targetRel), rule.pattern) ||
          path.posix.matchesGlob(targetRel, rule.pattern);
      }
    } catch {
      matched = false;
    }
    if (matched) ignored = !rule.negated;
  }
  return ignored;
}

export interface SkillRootScanResult {
  files: string[];
  blockedDirs: string[];
  blockedSkillNames: string[];
}

export interface SkillRootScanOptions {
  maxDepth?: number;
  safeReadOpts?: SafeSkillReadOptions;
}

function collectSkillNamesUnderBlockedDir(
  dir: string,
  rootDir: string,
  depth: number,
  maxDepth: number,
  inheritedRules: readonly IgnoreRule[],
  safeReadOpts: SafeSkillReadOptions | undefined,
  visited: Set<string>,
  names: Set<string>,
): void {
  const realDir = realpathNearestExisting(dir) ?? path.resolve(dir);
  if (visited.has(realDir)) return;
  visited.add(realDir);

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }

  if (depth > 0 && entries.some((e) => e.name === "SKILL.md" && (e.isFile() || e.isSymbolicLink()))) {
    const skillFile = path.resolve(dir, "SKILL.md");
    const relPosix = path.relative(rootDir, skillFile).replace(/\\/g, "/");
    // Honor inherited ignore rules from ancestors so already-ignored drafts never shadow valid skills.
    if (isIgnoredByRules(relPosix, false, inheritedRules)) return;

    const dirBase = path.basename(dir);
    let declaredName: string | undefined;
    if (safeReadOpts) {
      const readRes = readSkillFileSafely(skillFile, safeReadOpts);
      if (readRes.kind === "ok") {
        declaredName = parseSkillFrontmatter(readRes.content).name;
      }
    }
    const effectiveName = declaredName ?? dirBase;
    if (isValidSkillName(effectiveName)) names.add(effectiveName);
    return;
  }

  if (depth >= maxDepth) return;

  for (const entry of entries) {
    if (entry.name.startsWith(".") || SKIP_SCAN_DIRS.has(entry.name)) continue;
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    if (!isValidSkillName(entry.name)) continue;
    const nextDir = path.resolve(dir, entry.name);
    if (!isContainedInsideRoot(rootDir, nextDir)) continue;
    const relPosix = path.relative(rootDir, nextDir).replace(/\\/g, "/");
    if (isIgnoredByRules(relPosix, true, inheritedRules)) continue;
    collectSkillNamesUnderBlockedDir(
      nextDir,
      rootDir,
      depth + 1,
      maxDepth,
      inheritedRules,
      safeReadOpts,
      visited,
      names,
    );
  }
}

/**
 * Recursively find `SKILL.md` files beneath `rootDir` (matching Pi's discovery rules:
 * skip hidden dotfiles/dirs, honor `.gitignore`/`.ignore`/`.fdignore`, fail closed on
 * unusable ignore files while returning blocked directories and shadowed skill names so
 * neither `pi.getCommands()` nor lower-precedence fallbacks can bypass the fail-closed decision).
 */
export function scanSkillFilesInRootWithBlocked(
  rootDir: string,
  maxDepthOrOpts: number | SkillRootScanOptions = MAX_SKILL_SCAN_DEPTH,
): SkillRootScanResult {
  const maxDepth = typeof maxDepthOrOpts === "number" ? maxDepthOrOpts : (maxDepthOrOpts.maxDepth ?? MAX_SKILL_SCAN_DEPTH);
  const safeReadOpts = typeof maxDepthOrOpts === "number" ? undefined : maxDepthOrOpts.safeReadOpts;
  const resolvedRoot = path.resolve(rootDir);
  const found: string[] = [];
  const blockedDirs = new Set<string>();
  const blockedSkillNames = new Set<string>();
  const visitedDirs = new Set<string>();

  const walk = (dir: string, depth: number, inheritedRules: readonly IgnoreRule[]): void => {
    const realDir = realpathNearestExisting(dir) ?? path.resolve(dir);
    if (visitedDirs.has(realDir)) return;
    visitedDirs.add(realDir);

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e: any) {
      if (e?.code !== "ENOENT" && e?.code !== "ENOTDIR") {
        log.debug("skill_root_read_failed", { dir, error: String(e?.message ?? e).slice(0, 120) });
      }
      return;
    }

    const dirIgnore = loadIgnoreRulesForDir(dir, resolvedRoot);
    if (dirIgnore.failClosed) {
      blockedDirs.add(path.resolve(dir));
      blockedDirs.add(realDir);
      collectSkillNamesUnderBlockedDir(
        dir,
        resolvedRoot,
        depth,
        maxDepth,
        inheritedRules,
        safeReadOpts,
        new Set<string>(),
        blockedSkillNames,
      );
      return;
    }
    const activeRules = dirIgnore.rules.length > 0 ? [...inheritedRules, ...dirIgnore.rules] : inheritedRules;

    entries.sort((a, b) => a.name.localeCompare(b.name));

    if (depth > 0) {
      const hasSkillMd = entries.some((e) => e.name === "SKILL.md" && (e.isFile() || e.isSymbolicLink()));
      if (hasSkillMd) {
        const skillFile = path.resolve(dir, "SKILL.md");
        const relPosix = path.relative(resolvedRoot, skillFile).replace(/\\/g, "/");
        if (
          isContainedInsideRoot(resolvedRoot, skillFile) &&
          !isIgnoredByRules(relPosix, false, activeRules)
        ) {
          found.push(skillFile);
        }
        return;
      }
    }

    if (depth >= maxDepth) return;

    for (const entry of entries) {
      // Match Pi's skills loader: never descend into hidden entries (`.draft`, `.git`, etc.) or `node_modules`.
      if (entry.name.startsWith(".") || SKIP_SCAN_DIRS.has(entry.name)) continue;
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (!isValidSkillName(entry.name)) continue;

      const nextDir = path.resolve(dir, entry.name);
      if (!isContainedInsideRoot(resolvedRoot, nextDir)) {
        log.warn("skill_path_traversal_rejected", { rootDir: resolvedRoot, entry: entry.name });
        continue;
      }

      const relPosix = path.relative(resolvedRoot, nextDir).replace(/\\/g, "/");
      if (isIgnoredByRules(relPosix, true, activeRules)) continue;

      walk(nextDir, depth + 1, activeRules);
    }
  };

  walk(resolvedRoot, 0, []);
  return {
    files: found,
    blockedDirs: [...blockedDirs],
    blockedSkillNames: [...blockedSkillNames],
  };
}

/** Recursively find `SKILL.md` files beneath `rootDir`. */
export function scanSkillFilesInRoot(rootDir: string, maxDepth = MAX_SKILL_SCAN_DEPTH): string[] {
  return scanSkillFilesInRootWithBlocked(rootDir, maxDepth).files;
}

/**
 * Compute canonical untrusted project roots (`cwd` and main checkout root when linked)
 * so untrusted sessions reject any skill resolving into the checkout, including symlinks
 * from user skill directories or external command entries.
 */
export function resolveProjectBoundaryRoots(cwd: string, includeMainCheckout = true): string[] {
  const resolvedCwd = path.resolve(cwd);
  const roots = new Set<string>([resolvedCwd, realpathNearestExisting(resolvedCwd) ?? resolvedCwd]);
  if (includeMainCheckout) {
    const mainRoot = path.resolve(resolveMainCheckoutRoot(resolvedCwd));
    roots.add(mainRoot);
    roots.add(realpathNearestExisting(mainRoot) ?? mainRoot);
  }
  return [...roots];
}

function readConfiguredSkillRootsFromDir(settingsDir: string, homeDir: string): string[] {
  const raw = readIgnoreFileNonBlocking(path.join(settingsDir, "settings.json"));
  if (raw.kind !== "ok") return [];
  const roots = new Set<string>();
  try {
    const parsed = JSON.parse(raw.content) as { skills?: unknown } | null;
    const skillEntries = Array.isArray(parsed?.skills)
      ? parsed.skills
      : (parsed?.skills && typeof parsed.skills === "object" && Array.isArray((parsed.skills as any).customDirectories)
        ? (parsed.skills as any).customDirectories
        : []);
    for (const entry of skillEntries) {
      if (typeof entry !== "string") continue;
      const trimmed = entry.trim();
      if (!trimmed || trimmed.startsWith("!") || trimmed.startsWith("+") || trimmed.startsWith("-")) continue;
      const expanded = expandHomePath(trimmed, homeDir);
      if (!expanded) continue;
      const abs = path.resolve(settingsDir, expanded);
      roots.add(abs);
      const real = realpathNearestExisting(abs);
      if (real) roots.add(real);
    }
  } catch {
    return [];
  }
  return [...roots];
}

/**
 * Resolve ONLY the active Pi settings.json directory that corresponds to this extra
 * candidate's scope — never mixing inactive settings files (such as main-checkout
 * `.pi/settings.json` in a linked worktree, cross-scope settings, or default `~/.pi/agent`
 * when `PI_CODING_AGENT_DIR` / `--agent-dir` is active).
 */
function readConfiguredSkillRootsForCandidate(
  scope: ExtraSkillCandidate["scope"],
  explicitBaseDir: string | undefined,
  resolvedCwd: string,
  homeDir: string,
  hasExplicitHomeDir: boolean,
): string[] {
  if (scope === "project") {
    return readConfiguredSkillRootsFromDir(path.join(resolvedCwd, ".pi"), homeDir);
  }
  if (scope === "user") {
    const activeAgentDir = hasExplicitHomeDir
      ? path.join(homeDir, ".pi", "agent")
      : resolvePiAgentDir();
    // Honor an explicit user baseDir when it carries its own settings.json (e.g. custom --agent-dir).
    const settingsDir =
      explicitBaseDir && explicitBaseDir.trim() && fs.existsSync(path.join(path.resolve(explicitBaseDir), "settings.json"))
        ? path.resolve(explicitBaseDir)
        : activeAgentDir;
    return readConfiguredSkillRootsFromDir(settingsDir, homeDir);
  }
  if (explicitBaseDir && explicitBaseDir.trim()) {
    return readConfiguredSkillRootsFromDir(path.resolve(explicitBaseDir), homeDir);
  }
  return [];
}

function resolveExtraCandidateIgnoreRoot(
  resolvedFile: string,
  explicitBaseDir: string | undefined,
  configuredRoots: readonly string[],
): string {
  const skillDir = path.dirname(resolvedFile);

  // 1. Prefer the most-specific explicitly configured skill root from Pi's settings.json
  // so hidden configured directories (e.g. `.team-skills`) act as their own root and
  // parent ignore rules above the configured root are never applied.
  let bestConfigured: string | null = null;
  for (const root of configuredRoots) {
    if (isContainedInsideRoot(root, resolvedFile)) {
      if (!bestConfigured || root.length > bestConfigured.length) {
        bestConfigured = root;
      }
    }
  }
  if (bestConfigured) return bestConfigured;

  // 2. Use Pi's explicit sourceInfo.baseDir when it contains the skill file.
  if (explicitBaseDir && explicitBaseDir.trim()) {
    const resolvedBase = path.resolve(explicitBaseDir);
    if (isContainedInsideRoot(resolvedBase, resolvedFile)) {
      return resolvedBase;
    }
  }

  // 3. Fall back to the nearest `skills` ancestor within MAX_SKILL_SCAN_DEPTH (stopping
  // before any hidden directory so explicitly configured hidden dirs are never dropped).
  let cur = path.dirname(skillDir);
  for (let i = 0; i < MAX_SKILL_SCAN_DEPTH; i++) {
    const base = path.basename(cur);
    if (base === "skills") return cur;
    if (base.startsWith(".")) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  // 4. Never guess an arbitrary ancestor above an unknown external directory; evaluate
  // only the skill directory itself.
  return skillDir;
}

type ExtraIgnoreCheckResult = "allowed" | "ignored" | "fail_closed";

/**
 * Evaluate ignore files along EVERY ancestor from the external skill's authoritative root
 * (`settings.json` configured root, `sourceInfo.baseDir`, or nearest `skills` root) down
 * to the skill directory itself.
 * Distinguishes readable ignore exclusions (`"ignored"`, which must NOT shadow valid
 * lower-precedence skills) from unusable ignore files (`"fail_closed"`, which reserve the name).
 */
function checkExtraCandidateIgnore(
  resolvedFile: string,
  explicitBaseDir: string | undefined,
  configuredRoots: readonly string[],
): ExtraIgnoreCheckResult {
  const rootDir = resolveExtraCandidateIgnoreRoot(resolvedFile, explicitBaseDir, configuredRoots);
  const relFromRoot = path.relative(rootDir, resolvedFile);
  if (!relFromRoot || relFromRoot.startsWith("..") || path.isAbsolute(relFromRoot)) {
    const skillDir = path.dirname(resolvedFile);
    return loadIgnoreRulesForDir(skillDir, skillDir).failClosed ? "fail_closed" : "allowed";
  }
  const parts = relFromRoot.split(path.sep);
  const activeRules: IgnoreRule[] = [];
  let currentDir = rootDir;

  const rootIgnore = loadIgnoreRulesForDir(currentDir, rootDir);
  if (rootIgnore.failClosed) return "fail_closed";
  activeRules.push(...rootIgnore.rules);

  for (let i = 0; i < parts.length - 1; i++) {
    const segment = parts[i];
    if (segment.startsWith(".") || SKIP_SCAN_DIRS.has(segment)) return "ignored";
    currentDir = path.join(currentDir, segment);
    const relDirPosix = parts.slice(0, i + 1).join("/");
    if (isIgnoredByRules(relDirPosix, true, activeRules)) return "ignored";
    const subIgnore = loadIgnoreRulesForDir(currentDir, rootDir);
    if (subIgnore.failClosed) return "fail_closed";
    activeRules.push(...subIgnore.rules);
  }

  const relFilePosix = parts.join("/");
  return isIgnoredByRules(relFilePosix, false, activeRules) ? "ignored" : "allowed";
}

/**
 * Scan standard Pi skill directories (plus optional `pi.getCommands()` candidates) in
 * precedence order and return active triggerable skills (deduplicated by skill name).
 */
export function discoverTriggeredSkills(
  cwd: string,
  options: DiscoverSkillTriggersOptions = {},
): TriggeredSkill[] {
  const resolvedCwd = path.resolve(cwd);
  const homeDir = options.homeDir ?? os.homedir();
  const packageSkillsDir = options.packageSkillsDir ?? DEFAULT_PACKAGE_SKILLS_DIR;
  const includeProject = options.includeProjectSkills !== false;
  const restrictedFolders = options.restrictedFolders ?? loadRestrictedFolders(resolvedCwd);
  const untrustedRoots = includeProject
    ? []
    : resolveProjectBoundaryRoots(resolvedCwd, options.includeMainCheckout !== false);
  const safeReadOpts: SafeSkillReadOptions = {
    cwd: resolvedCwd,
    homeDir,
    restrictedFolders,
    untrustedRoots,
  };
  const hasExplicitHomeDir = options.homeDir !== undefined;
  const configuredRootsCache = new Map<string, string[]>();
  const getConfiguredRoots = (scope: ExtraSkillCandidate["scope"], baseDir?: string): string[] => {
    const cacheKey = `${scope ?? ""}\0${baseDir ?? ""}`;
    const cached = configuredRootsCache.get(cacheKey);
    if (cached) return cached;
    const roots = readConfiguredSkillRootsForCandidate(scope, baseDir, resolvedCwd, homeDir, hasExplicitHomeDir);
    configuredRootsCache.set(cacheKey, roots);
    return roots;
  };

  const projectExtras: ExtraSkillCandidate[] = [];
  const nonProjectExtras: ExtraSkillCandidate[] = [];
  for (const extra of options.extraSkillCandidates ?? []) {
    if (!extra?.filePath) continue;
    if (extra.scope === "project") {
      if (includeProject) projectExtras.push(extra);
    } else {
      nonProjectExtras.push(extra);
    }
  }

  const candidateBatches: Array<{
    files: Array<{
      filePath: string;
      fallbackName: string;
      baseDir?: string;
      scope?: ExtraSkillCandidate["scope"];
      fromExtra?: boolean;
    }>;
    blockedSkillNames?: string[];
  }> = [];
  const allBlockedDirs: string[] = [];

  const addRootBatch = (rootDir: string): void => {
    const scan = scanSkillFilesInRootWithBlocked(rootDir, { safeReadOpts });
    if (scan.blockedDirs.length > 0) {
      allBlockedDirs.push(...scan.blockedDirs);
    }
    const files = scan.files.map((filePath) => ({
      filePath,
      fallbackName: path.basename(path.dirname(filePath)),
    }));
    if (files.length > 0 || scan.blockedSkillNames.length > 0) {
      candidateBatches.push({ files, blockedSkillNames: scan.blockedSkillNames });
    }
  };

  if (includeProject) {
    addRootBatch(path.join(resolvedCwd, ".pi", "skills"));
    if (options.includeMainCheckout !== false) {
      const mainRoot = resolveMainCheckoutRoot(resolvedCwd);
      if (path.resolve(mainRoot) !== resolvedCwd) {
        addRootBatch(path.join(mainRoot, ".pi", "skills"));
      }
    }
    if (projectExtras.length > 0) {
      candidateBatches.push({
        files: projectExtras.map((e) => ({
          filePath: path.resolve(e.filePath),
          fallbackName: e.name && isValidSkillName(e.name) ? e.name : path.basename(path.dirname(e.filePath)),
          baseDir: e.baseDir,
          scope: e.scope,
          fromExtra: true,
        })),
      });
    }
  }

  addRootBatch(path.join(homeDir, ".pi", "agent", "skills"));
  addRootBatch(path.join(homeDir, ".agents", "skills"));
  if (nonProjectExtras.length > 0) {
    candidateBatches.push({
      files: nonProjectExtras.map((e) => ({
        filePath: path.resolve(e.filePath),
        fallbackName: e.name && isValidSkillName(e.name) ? e.name : path.basename(path.dirname(e.filePath)),
        baseDir: e.baseDir,
        scope: e.scope,
        fromExtra: true,
      })),
    });
  }
  addRootBatch(packageSkillsDir);

  const seenNames = new Set<string>();
  const seenFiles = new Set<string>();
  const triggered: TriggeredSkill[] = [];

  for (const batch of candidateBatches) {
    // Reserve skill names shadowed under a fail-closed ignore directory in this tier so
    // lower-precedence copies (e.g. user skills) cannot override a blocked higher-precedence skill.
    for (const blockedName of batch.blockedSkillNames ?? []) {
      if (isValidSkillName(blockedName)) seenNames.add(blockedName);
    }

    for (const { filePath, fallbackName, baseDir, scope, fromExtra } of batch.files) {
      const resolvedFile = path.resolve(filePath);
      if (seenFiles.has(resolvedFile)) continue;
      seenFiles.add(resolvedFile);

      // Reject candidates (including pi.getCommands() entries) inside any fail-closed ignore directory.
      if (allBlockedDirs.length > 0) {
        const realCandidate = realpathNearestExisting(resolvedFile) ?? resolvedFile;
        if (isInsideAnyRoot(resolvedFile, allBlockedDirs) || isInsideAnyRoot(realCandidate, allBlockedDirs)) {
          log.warn("skill_skipped_blocked_ignore_dir", { path: resolvedFile });
          if (isValidSkillName(fallbackName)) seenNames.add(fallbackName);
          continue;
        }
      }
      if (fromExtra) {
        const configuredSkillRoots = getConfiguredRoots(scope, baseDir);
        const extraIgnoreStatus = checkExtraCandidateIgnore(resolvedFile, baseDir, configuredSkillRoots);
        if (extraIgnoreStatus === "ignored") {
          // Explicitly ignored by a readable rule: skip without reserving name so a valid
          // lower-precedence user skill of the same name can still load.
          continue;
        }
        if (extraIgnoreStatus === "fail_closed") {
          log.warn("skill_skipped_blocked_ignore_dir", { path: resolvedFile, baseDir });
          if (isValidSkillName(fallbackName)) seenNames.add(fallbackName);
          continue;
        }
      }

      const readRes = readSkillFileSafely(resolvedFile, safeReadOpts);

      if (readRes.kind === "missing") continue;
      if (readRes.kind === "restricted") {
        log.warn("skill_skipped_restricted_folder", {
          path: resolvedFile,
          restrictedRoot: readRes.restrictedRoot,
        });
        if (isValidSkillName(fallbackName)) seenNames.add(fallbackName);
        continue;
      }
      if (readRes.kind === "untrusted") {
        log.warn("skill_skipped_untrusted_project_target", { path: resolvedFile });
        if (isValidSkillName(fallbackName)) seenNames.add(fallbackName);
        continue;
      }
      if (readRes.kind === "oversized") {
        log.warn("skill_skipped_too_large", {
          path: resolvedFile,
          bytes: readRes.bytes,
          maxBytes: SKILL_MAX_BYTES,
        });
        if (isValidSkillName(fallbackName)) seenNames.add(fallbackName);
        continue;
      }
      if (readRes.kind === "unreadable") {
        if (isValidSkillName(fallbackName)) seenNames.add(fallbackName);
        continue;
      }

      const cached = rawSkillParseCache.get(resolvedFile);
      let parsed: ParsedSkillFrontmatter;
      if (cached && cached.stamp === readRes.stamp) {
        parsed = cached.parsed;
      } else {
        parsed = parseSkillFrontmatter(readRes.content);
        setBounded(rawSkillParseCache, resolvedFile, { stamp: readRes.stamp, parsed }, RAW_SKILL_CACHE_MAX);
      }

      const name = parsed.name ?? fallbackName;
      if (!isValidSkillName(name)) continue;
      if (seenNames.has(name)) continue;
      seenNames.add(name);

      if (parsed.disableModelInvocation) {
        log.debug("skill_auto_load_disabled", { name, path: resolvedFile });
        continue;
      }
      if (!hasSkillTriggers(parsed.triggers)) continue;

      triggered.push({
        name,
        filePath: resolvedFile,
        realFilePath: readRes.realPath,
        triggers: parsed.triggers,
        body: parsed.body.trim(),
      });
    }
  }

  return triggered;
}

function toIdentity(skill: Pick<TriggeredSkill, "name" | "filePath" | "realFilePath">): PendingSkillIdentity {
  return { name: skill.name, filePath: skill.filePath, realFilePath: skill.realFilePath };
}

function sameSkillIdentity(a: PendingSkillIdentity, b: Pick<TriggeredSkill, "name" | "filePath" | "realFilePath">): boolean {
  return a.name === b.name && a.filePath === b.filePath && a.realFilePath === b.realFilePath;
}

function queuePendingSkillsForCall(
  state: SkillTriggersSessionState,
  targetCallId: string,
  skills: readonly PendingSkillIdentity[],
): void {
  if (targetCallId) {
    const existing = state.pendingSkillsByCallId.get(targetCallId) ?? [];
    const existingNames = new Set(existing.map((s) => s.name));
    const merged = [...existing, ...skills.filter((s) => !existingNames.has(s.name))];
    state.pendingSkillsByCallId.set(targetCallId, merged);
  }
  for (const ident of skills) {
    state.pendingSkills.set(ident.name, ident);
  }
}

function markSkillNamesDelivered(state: SkillTriggersSessionState, names: Iterable<string>): void {
  const nameSet = new Set(names);
  for (const name of nameSet) {
    state.deliveredSkills.add(name);
    state.pendingSkills.delete(name);
  }
  for (const [cid, list] of state.pendingSkillsByCallId.entries()) {
    const remaining = list.filter((s) => !nameSet.has(s.name));
    if (remaining.length === 0) state.pendingSkillsByCallId.delete(cid);
    else state.pendingSkillsByCallId.set(cid, remaining);
  }
}

function extractReadInputPath(input: Record<string, unknown> | undefined): string | null {
  if (!input || typeof input !== "object") return null;
  for (const key of ["path", "filePath", "file"]) {
    const val = input[key];
    if (typeof val === "string" && val.trim().length > 0) return val.trim();
  }
  return null;
}

/**
 * Determine whether a `read` tool_result delivered the full skill body to the model:
 * rejects ranged reads (`offset`/`limit`), empty content, and results ending with Pi's
 * truncation footer line (without falsely flagging documentation quoting that text mid-body).
 */
function isFullReadResult(
  input: Record<string, unknown> | undefined,
  content: unknown,
): boolean {
  if (input && (input.offset !== undefined || input.limit !== undefined)) {
    return false;
  }
  if (!Array.isArray(content) || content.length === 0) return false;
  const textParts = content
    .filter((b: any) => b && b.type === "text" && typeof b.text === "string")
    .map((b: any) => b.text as string);
  const combined = textParts.join("\n").trim();
  if (!combined) return false;
  const lines = combined.split(/\r?\n/);
  const lastNonEmptyLine = lines[lines.length - 1]?.trim() ?? "";
  if (READ_TRUNCATION_FOOTER_RE.test(lastNonEmptyLine)) return false;
  return true;
}

/**
 * Resolve a `read` tool path against discovered skills.
 * Calls `expandHomePath` directly (which already runs `normalizeToolPath` once) so a real
 * filename starting with `@` (passed as `@@file`) only has one tool prefix stripped.
 */
export function findSkillsMatchingReadPath(
  skills: readonly TriggeredSkill[],
  rawReadPath: string,
  cwd: string,
  homeDir = os.homedir(),
): TriggeredSkill[] {
  const normalized = expandHomePath(rawReadPath, homeDir);
  if (!normalized) return [];
  const resolved = path.resolve(cwd, normalized);
  const real = realpathNearestExisting(resolved) ?? resolved;
  return skills.filter((s) => s.filePath === resolved || s.realFilePath === real || s.filePath === real);
}

function isProjectTrusted(ctx: any): boolean {
  return typeof ctx?.isProjectTrusted !== "function" || ctx.isProjectTrusted() === true;
}

function extractExtraSkillCandidatesFromPi(pi: any): ExtraSkillCandidate[] {
  if (typeof pi?.getCommands !== "function") return [];
  try {
    const commands = pi.getCommands();
    if (!Array.isArray(commands)) return [];
    const out: ExtraSkillCandidate[] = [];
    for (const cmd of commands) {
      if (cmd?.source !== "skill") continue;
      const rawPath = cmd?.sourceInfo?.path;
      if (typeof rawPath !== "string" || !rawPath.trim()) continue;
      const name = typeof cmd.name === "string" && cmd.name.startsWith("skill:")
        ? cmd.name.slice("skill:".length)
        : undefined;
      const rawScope = cmd?.sourceInfo?.scope;
      const scope = rawScope === "project" || rawScope === "user" || rawScope === "temporary"
        ? rawScope
        : undefined;
      const rawBaseDir = cmd?.sourceInfo?.baseDir;
      const baseDir = typeof rawBaseDir === "string" && rawBaseDir.trim() ? rawBaseDir : undefined;
      out.push({ name, filePath: rawPath, baseDir, scope });
    }
    return out;
  } catch (e: any) {
    log.debug("get_commands_failed", { error: String(e?.message ?? e).slice(0, 120) });
    return [];
  }
}

function computeDeliveryCharBudget(ctx: any, configuredMax?: number): number {
  const cap = configuredMax ?? MAX_AUTO_LOADED_SKILLS_CHARS;
  const contextWindow = Number(ctx?.model?.contextWindow);
  if (Number.isFinite(contextWindow) && contextWindow > 0) {
    const modelCharCap = Math.floor(contextWindow * 0.25 * 4);
    return Math.min(cap, modelCharCap);
  }
  return cap;
}

/**
 * Register opt-in SKILL.md frontmatter triggers on the Pi extension API.
 */
export function registerSkillTriggers(
  pi: ExtensionAPI,
  options: DiscoverSkillTriggersOptions = {},
): void {
  const isSubagent = () => process.env.PI_SUBAGENT_CHILD === "1";
  const sessionStates = new Map<string, SkillTriggersSessionState>();

  function getSessionState(ctx: any): SkillTriggersSessionState {
    const key = resolveBridgeSessionKey(ctx);
    const cwd = ctx?.cwd || process.cwd();
    const existing = sessionStates.get(key);
    if (existing && existing.cwd === cwd) {
      return existing;
    }
    const fresh: SkillTriggersSessionState = {
      cwd,
      deliveredSkills: new Set<string>(),
      pendingSkills: new Map<string, PendingSkillIdentity>(),
      pendingSkillsByCallId: new Map<string, PendingSkillIdentity[]>(),
      turnCatalog: null,
      turnCatalogTrusted: true,
    };
    setBounded(sessionStates, key, fresh, SESSION_STATES_MAX);
    return fresh;
  }

  function resetSessionState(ctx: any, reason: string): void {
    const key = resolveBridgeSessionKey(ctx);
    const hadState = sessionStates.delete(key);
    log.debug("session_state_cleared", { sessionKey: key, reason, hadState });
  }

  function resolveCatalog(state: SkillTriggersSessionState, ctx: any, forceRefresh = false): TriggeredSkill[] {
    const trusted = isProjectTrusted(ctx);
    if (!forceRefresh && state.turnCatalog !== null && state.turnCatalogTrusted === trusted) {
      return state.turnCatalog;
    }
    const cwd = ctx?.cwd || process.cwd();
    const extraFromPi = extractExtraSkillCandidatesFromPi(pi);
    const extraSkillCandidates =
      options.extraSkillCandidates && extraFromPi.length > 0
        ? [...options.extraSkillCandidates, ...extraFromPi]
        : (options.extraSkillCandidates ?? (extraFromPi.length > 0 ? extraFromPi : undefined));

    const catalog = discoverTriggeredSkills(cwd, {
      ...options,
      includeProjectSkills: options.includeProjectSkills ?? trusted,
      extraSkillCandidates,
    });
    state.turnCatalog = catalog;
    state.turnCatalogTrusted = trusted;
    return catalog;
  }

  pi.on("session_start", (event, ctx) => {
    resetSessionState(ctx, `session_start:${(event as any)?.reason ?? "unknown"}`);
  });

  pi.on("session_compact", (event, ctx) => {
    const sessionKey = resolveBridgeSessionKey(ctx);
    sessionStates.delete(sessionKey);
    log.info("session_compact_cleared", {
      sessionKey,
      reason: (event as any)?.reason,
      fromExtension: (event as any)?.fromExtension,
    });
  });

  pi.on("session_tree", (event, ctx) => {
    resetSessionState(ctx, `session_tree:${(event as any)?.newLeafId ?? "none"}`);
  });

  pi.on("session_shutdown", (event, ctx) => {
    if ((event as any)?.reason === "reload") return;
    resetSessionState(ctx, `session_shutdown:${(event as any)?.reason ?? "unknown"}`);
  });

  pi.on("before_agent_start", async (event, ctx) => {
    if (isSubagent()) return;
    try {
      const state = getSessionState(ctx);
      const catalog = resolveCatalog(state, ctx, true);
      const catalogByName = new Map(catalog.map((s) => [s.name, s]));
      const matched: TriggeredSkill[] = [];
      const matchedNames = new Set<string>();

      // Stale per-callId buckets from a previous turn can be cleared, while pendingSkills
      // retains budget-deferred identities until actually delivered or invalidated.
      state.pendingSkillsByCallId.clear();

      if (state.pendingSkills.size > 0) {
        for (const [name, pending] of [...state.pendingSkills.entries()]) {
          if (state.deliveredSkills.has(name)) {
            state.pendingSkills.delete(name);
            continue;
          }
          const liveSkill = catalogByName.get(name);
          if (!liveSkill || !sameSkillIdentity(pending, liveSkill)) {
            // Skill was deleted, disabled, or replaced by a different copy — drop stale queue entry.
            state.pendingSkills.delete(name);
            continue;
          }
          if (!matchedNames.has(liveSkill.name)) {
            matchedNames.add(liveSkill.name);
            matched.push(liveSkill);
          }
        }
      }

      const prompt = event.messageType === "user" ? event.prompt : undefined;
      if (prompt && catalog.length > 0) {
        for (const skill of catalog) {
          if (state.deliveredSkills.has(skill.name) || matchedNames.has(skill.name)) continue;
          if (matchSkillForPrompt(skill, prompt)) {
            matchedNames.add(skill.name);
            matched.push(skill);
          }
        }
      }

      if (matched.length === 0) return;

      const budget = computeDeliveryCharBudget(ctx, options.maxInjectedChars);
      const { selected, skipped } = selectSkillsWithinBudget(matched, budget);
      if (skipped.length > 0) {
        log.warn("skills_skipped_budget", {
          hook: "before_agent_start",
          budgetChars: budget,
          skipped: skipped.map((s) => s.name),
        });
      }
      if (selected.length === 0) return;

      // Only mark selected skills delivered; any queued skills skipped by budget remain
      // in state.pendingSkills for delivery on a later turn.
      markSkillNamesDelivered(state, selected.map((s) => s.name));
      log.info("skills_auto_loaded", {
        hook: "before_agent_start",
        skills: selected.map((s) => s.name),
      });
      return {
        message: {
          customType: "auto-loaded-skill",
          content: formatAutoLoadedSkills(selected),
          display: false,
        },
      };
    } catch (e: any) {
      log.warn("before_agent_start_failed", { error: String(e?.message ?? e).slice(0, 160) });
    }
  });

  pi.on("tool_call", async (event, ctx) => {
    if (isSubagent()) return;
    try {
      const state = getSessionState(ctx);
      const catalog = resolveCatalog(state, ctx, false);
      if (catalog.length === 0) return;

      const toolName = typeof (event as any)?.toolName === "string" ? (event as any).toolName : "";
      const input = (event as any)?.input as Record<string, unknown> | undefined;
      const matched: PendingSkillIdentity[] = [];
      for (const skill of catalog) {
        if (state.deliveredSkills.has(skill.name)) continue;
        if (matchSkillForTool(skill, toolName, input)) {
          matched.push(toIdentity(skill));
        }
      }
      if (matched.length === 0) return;

      const callId = typeof (event as any)?.toolCallId === "string" ? (event as any).toolCallId : "";
      const parentCallId = typeof (event as any)?.parentToolCallId === "string" ? (event as any).parentToolCallId : "";
      const targetCallId = parentCallId || callId;
      queuePendingSkillsForCall(state, targetCallId, matched);
      log.debug("skills_matched_tool_call", {
        toolName,
        callId: callId || undefined,
        parentToolCallId: parentCallId || undefined,
        skills: matched.map((s) => s.name),
      });
    } catch (e: any) {
      log.warn("tool_call_failed", { error: String(e?.message ?? e).slice(0, 160) });
    }
  });

  pi.on("tool_result", async (event, ctx) => {
    if (isSubagent()) return;
    try {
      const cwd = ctx?.cwd || process.cwd();
      const state = getSessionState(ctx);
      const toolName = typeof (event as any)?.toolName === "string" ? (event as any).toolName : "";
      const input = (event as any)?.input as Record<string, unknown> | undefined;
      const isError = Boolean((event as any)?.isError);
      const callId = typeof (event as any)?.toolCallId === "string" ? (event as any).toolCallId : "";
      const parentCallId = typeof (event as any)?.parentToolCallId === "string" ? (event as any).parentToolCallId : "";

      const needsRefresh =
        MUTATING_CACHE_TOOLS.has(toolName) ||
        (Boolean(callId) && state.pendingSkillsByCallId.has(callId));
      if (needsRefresh) state.turnCatalog = null;
      const catalog = resolveCatalog(state, ctx, needsRefresh);
      const catalogByName = new Map(catalog.map((s) => [s.name, s]));

      // Mark skill delivered only on a top-level, non-error, full (non-ranged, non-truncated) read.
      if (
        toolName === "read" &&
        !parentCallId &&
        !isError &&
        catalog.length > 0 &&
        isFullReadResult(input, (event as any)?.content)
      ) {
        const rawReadPath = extractReadInputPath(input);
        if (rawReadPath) {
          const homeDir = options.homeDir ?? os.homedir();
          const readMatches = findSkillsMatchingReadPath(catalog, rawReadPath, cwd, homeDir);
          if (readMatches.length > 0) {
            markSkillNamesDelivered(state, readMatches.map((s) => s.name));
            log.debug("skill_marked_delivered_via_read", {
              skills: readMatches.map((s) => s.name),
              path: rawReadPath,
            });
          }
        }
      }

      const delivered: TriggeredSkill[] = [];
      const deliveredNames = new Set<string>();

      // Re-validate queued entries by full identity so deleted, disabled, or replaced skills never fire.
      if (callId && state.pendingSkillsByCallId.has(callId)) {
        const queued = state.pendingSkillsByCallId.get(callId) ?? [];
        state.pendingSkillsByCallId.delete(callId);
        for (const pending of queued) {
          if (state.deliveredSkills.has(pending.name) || deliveredNames.has(pending.name)) continue;
          const liveSkill = catalogByName.get(pending.name);
          if (!liveSkill || !sameSkillIdentity(pending, liveSkill)) {
            state.pendingSkills.delete(pending.name);
            continue;
          }
          deliveredNames.add(liveSkill.name);
          delivered.push(liveSkill);
        }
      }

      if (catalog.length > 0) {
        for (const skill of catalog) {
          if (state.deliveredSkills.has(skill.name) || deliveredNames.has(skill.name)) continue;
          if (matchSkillForTool(skill, toolName, input)) {
            deliveredNames.add(skill.name);
            delivered.push(skill);
          }
        }
      }

      if (delivered.length === 0) return;

      if (parentCallId) {
        queuePendingSkillsForCall(state, parentCallId, delivered.map(toIdentity));
        log.debug("skills_deferred_to_parent", {
          toolName,
          callId: callId || undefined,
          parentToolCallId: parentCallId,
          skills: delivered.map((s) => s.name),
        });
        return;
      }

      const budget = computeDeliveryCharBudget(ctx, options.maxInjectedChars);
      const { selected, skipped } = selectSkillsWithinBudget(delivered, budget);
      if (skipped.length > 0) {
        // Keep budget-skipped skills queued for a later turn.
        for (const s of skipped) {
          state.pendingSkills.set(s.name, toIdentity(s));
        }
        log.warn("skills_skipped_budget", {
          hook: "tool_result",
          toolName,
          budgetChars: budget,
          skipped: skipped.map((s) => s.name),
        });
      }
      if (selected.length === 0) return;

      markSkillNamesDelivered(state, selected.map((s) => s.name));
      const blockText = `\n\n${formatAutoLoadedSkills(selected)}`;
      const existingContent = Array.isArray((event as any).content) ? (event as any).content : [];
      log.info("skills_auto_loaded", {
        hook: "tool_result",
        toolName,
        skills: selected.map((s) => s.name),
      });
      return {
        content: [...existingContent, { type: "text" as const, text: blockText }],
        ...((event as any).structuredContent !== undefined
          ? { structuredContent: (event as any).structuredContent }
          : {}),
      };
    } catch (e: any) {
      log.warn("tool_result_failed", { error: String(e?.message ?? e).slice(0, 160) });
    }
  });
}
