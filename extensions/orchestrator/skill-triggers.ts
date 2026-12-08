/**
 * Opt-in compaction-aware SKILL.md frontmatter triggers (issue #1710).
 *
 * Reuses the lazy-injection and codemode tool-bubbling pattern from `rules.ts`:
 * - `trigger-keywords`: linear-time case-insensitive keyword/phrase match against user prompt (`before_agent_start`)
 * - `trigger-tools`: linear-time exact or `*` wildcard tool name match on `tool_call`/`tool_result` (incl. nested `codemode` calls)
 * - `trigger-bash`: whitespace-normalized command substring match against `bash` tool inputs
 * - `disable-model-invocation: true`: never auto-loaded (still participates in name precedence)
 * - Security boundaries: respects `ctx.isProjectTrusted()`, enforces `restricted_folders`
 *   (including symlink targets), 128 KB per-skill cap, combined delivery char budget, and path-traversal checks.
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
import { resolveBridgeSessionKey } from "../shared/session-bridge.js";
import {
  expandHomePath,
  loadRestrictedFolders,
  matchRestrictedFolder,
  normalizeToolPath,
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
const MUTATING_CACHE_TOOLS = new Set(["write", "edit", "multi_edit", "bash"]);
const READ_TRUNCATION_MARKER_RE = /(?:\[\d+ more lines in file\. Use offset=|\[Showing lines \d+-\d+ of \d+|\[Output truncated)/;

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
  scope?: "project" | "user" | "temporary";
}

export interface DiscoverSkillTriggersOptions {
  homeDir?: string;
  packageSkillsDir?: string;
  includeMainCheckout?: boolean;
  /** When false, project and main-checkout skill directories are skipped (untrusted projects). */
  includeProjectSkills?: boolean;
  /** Override restricted folders list (defaults to `loadRestrictedFolders(cwd)`). */
  restrictedFolders?: readonly string[];
  /** Additional skill files reported by Pi (e.g. from `pi.getCommands()`). */
  extraSkillCandidates?: readonly ExtraSkillCandidate[];
  /** Override max combined injected characters per delivery event (defaults to `MAX_AUTO_LOADED_SKILLS_CHARS`). */
  maxInjectedChars?: number;
}

interface CachedSkillParse {
  stamp: string;
  parsed: ParsedSkillFrontmatter | null; // null when skipped (>128KB)
}

interface SkillTriggersSessionState {
  cwd: string;
  deliveredSkills: Set<string>;
  /** Queued skill names (never stale body snapshots) waiting for next before_agent_start fallback. */
  pendingSkillNames: Set<string>;
  /** Queued skill names keyed by parent/target toolCallId. */
  pendingSkillNamesByCallId: Map<string, string[]>;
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
 * Strip an unquoted YAML inline comment (`# ...` preceded by whitespace or at start)
 * while preserving `#` inside single- or double-quoted strings.
 */
function stripYamlInlineComment(raw: string): string {
  let quote: string | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && i + 1 < raw.length) {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

function stripYamlQuotes(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
  ) {
    return value.slice(1, -1);
  }
  return value;
}

function splitTopLevelCommas(input: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: string | null = null;
  let bracketDepth = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote !== null) {
      current += ch;
      if (ch === "\\" && quote === '"' && i + 1 < input.length) {
        current += input[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === "[") {
      bracketDepth += 1;
      current += ch;
    } else if (ch === "]") {
      if (bracketDepth > 0) bracketDepth -= 1;
      current += ch;
    } else if (ch === "," && bracketDepth === 0) {
      parts.push(current);
      current = "";
    } else {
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
 * trigger keys) and strips unquoted inline `# ...` YAML comments.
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

  // Collect valid end positions after matching segment 0.
  let positions = new Set<number>();
  if (first === "") {
    // Leading `*` can start anywhere; track starts of identifier spans + every index matching segment 1.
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

  // Advance through each `*` + segment[s] using monotonic span expansion (strict O(n * k)).
  for (let s = 1; s < segments.length; s++) {
    const seg = segments[s];
    const isLast = s === segments.length - 1;
    const nextPositions = new Set<number>();
    const visitedStarts = new Set<number>();

    for (const startPos of positions) {
      // Expand across contiguous [a-z0-9_-]* chars from startPos.
      for (let cursor = startPos; cursor <= text.length; cursor++) {
        if (visitedStarts.has(cursor)) {
          // Any further character in this same [a-z0-9_-] run was already scanned.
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

type ReadSkillStatus =
  | { kind: "parsed"; parsed: ParsedSkillFrontmatter }
  | { kind: "oversized"; bytes: number }
  | { kind: "unreadable" }
  | { kind: "missing" };

function readSkillParsedCached(filePath: string): ReadSkillStatus {
  try {
    const st = fs.statSync(filePath, { bigint: true });
    if (!st.isFile()) return { kind: "missing" };
    const stamp = `${st.mtimeNs}:${st.ctimeNs}:${st.size}`;
    const size = Number(st.size);
    const cached = rawSkillParseCache.get(filePath);
    if (cached && cached.stamp === stamp) {
      return cached.parsed ? { kind: "parsed", parsed: cached.parsed } : { kind: "oversized", bytes: size };
    }
    if (size > SKILL_MAX_BYTES) {
      log.warn("skill_skipped_too_large", {
        path: filePath,
        bytes: size,
        maxBytes: SKILL_MAX_BYTES,
      });
      setBounded(rawSkillParseCache, filePath, { stamp, parsed: null }, RAW_SKILL_CACHE_MAX);
      return { kind: "oversized", bytes: size };
    }
    const raw = fs.readFileSync(filePath, "utf-8");
    const parsed = parseSkillFrontmatter(raw);
    setBounded(rawSkillParseCache, filePath, { stamp, parsed }, RAW_SKILL_CACHE_MAX);
    return { kind: "parsed", parsed };
  } catch (e: any) {
    rawSkillParseCache.delete(filePath);
    if (e?.code === "ENOENT" || e?.code === "ENOTDIR") {
      return { kind: "missing" };
    }
    log.debug("skill_read_failed", { path: filePath, error: String(e?.message ?? e).slice(0, 120) });
    return { kind: "unreadable" };
  }
}

function isContainedInsideRoot(rootDir: string, candidatePath: string): boolean {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedCandidate = path.resolve(candidatePath);
  const rel = path.relative(resolvedRoot, resolvedCandidate);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Recursively find `SKILL.md` files beneath `rootDir` (matching Pi's discovery rule:
 * if a directory contains `SKILL.md`, treat it as a skill root and do not recurse
 * further; otherwise recurse up to `maxDepth`).
 */
export function scanSkillFilesInRoot(rootDir: string, maxDepth = MAX_SKILL_SCAN_DEPTH): string[] {
  const found: string[] = [];
  const visitedDirs = new Set<string>();

  const walk = (dir: string, depth: number): void => {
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

    entries.sort((a, b) => a.name.localeCompare(b.name));

    // At depth > 0, if this directory directly holds SKILL.md, treat it as a skill leaf.
    if (depth > 0) {
      const hasSkillMd = entries.some((e) => e.name === "SKILL.md" && (e.isFile() || e.isSymbolicLink()));
      if (hasSkillMd) {
        const skillFile = path.resolve(dir, "SKILL.md");
        if (isContainedInsideRoot(rootDir, skillFile)) {
          found.push(skillFile);
        }
        return;
      }
    }

    if (depth >= maxDepth) return;

    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (SKIP_SCAN_DIRS.has(entry.name) || !isValidSkillName(entry.name)) continue;
      const nextDir = path.resolve(dir, entry.name);
      if (!isContainedInsideRoot(rootDir, nextDir)) {
        log.warn("skill_path_traversal_rejected", { rootDir, entry: entry.name });
        continue;
      }
      walk(nextDir, depth + 1);
    }
  };

  walk(rootDir, 0);
  return found;
}

/**
 * Scan standard Pi skill directories (plus optional `pi.getCommands()` candidates) in
 * precedence order and return active triggerable skills (deduplicated by skill name).
 *
 * Precedence (highest first):
 *   1. `<cwd>/.pi/skills/` (only when `includeProjectSkills !== false`)
 *   2. `<main-checkout>/.pi/skills/` (when `cwd` is a linked git worktree & project trusted)
 *   3. Project-scoped `extraSkillCandidates` (only when `includeProjectSkills !== false`)
 *   4. `<homeDir>/.pi/agent/skills/`
 *   5. `<homeDir>/.agents/skills/`
 *   6. User/other `extraSkillCandidates`
 *   7. Shipped `skills/`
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

  const candidateBatches: Array<{ files: Array<{ filePath: string; fallbackName: string }> }> = [];

  const addRootBatch = (rootDir: string): void => {
    const files = scanSkillFilesInRoot(rootDir).map((filePath) => ({
      filePath,
      fallbackName: path.basename(path.dirname(filePath)),
    }));
    if (files.length > 0) candidateBatches.push({ files });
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
      })),
    });
  }
  addRootBatch(packageSkillsDir);

  const seenNames = new Set<string>();
  const seenFiles = new Set<string>();
  const triggered: TriggeredSkill[] = [];

  for (const batch of candidateBatches) {
    for (const { filePath, fallbackName } of batch.files) {
      const resolvedFile = path.resolve(filePath);
      if (seenFiles.has(resolvedFile)) continue;
      seenFiles.add(resolvedFile);

      // Enforce restricted_folders BEFORE reading any bytes (closes symlink escape).
      if (restrictedFolders.length > 0) {
        const restricted = matchRestrictedFolder(resolvedFile, resolvedCwd, restrictedFolders, false, homeDir);
        if (restricted) {
          log.warn("skill_skipped_restricted_folder", {
            path: resolvedFile,
            restrictedRoot: restricted.restrictedRoot,
          });
          if (isValidSkillName(fallbackName)) seenNames.add(fallbackName);
          continue;
        }
      }

      const status = readSkillParsedCached(resolvedFile);
      if (status.kind === "missing") continue;
      if (status.kind === "oversized" || status.kind === "unreadable") {
        // Reserve fallback name so a lower-precedence copy never shadows an oversized/unreadable skill.
        if (isValidSkillName(fallbackName)) seenNames.add(fallbackName);
        continue;
      }

      const { parsed } = status;
      const name = parsed.name ?? fallbackName;
      if (!isValidSkillName(name)) continue;
      if (seenNames.has(name)) continue;
      seenNames.add(name);

      if (parsed.disableModelInvocation) {
        log.debug("skill_auto_load_disabled", { name, path: resolvedFile });
        continue;
      }
      if (!hasSkillTriggers(parsed.triggers)) continue;

      const realFilePath = realpathNearestExisting(resolvedFile) ?? resolvedFile;
      triggered.push({
        name,
        filePath: resolvedFile,
        realFilePath,
        triggers: parsed.triggers,
        body: parsed.body.trim(),
      });
    }
  }

  return triggered;
}

function queuePendingSkillNamesForCall(
  state: SkillTriggersSessionState,
  targetCallId: string,
  skillNames: string[],
): void {
  if (targetCallId) {
    const existing = state.pendingSkillNamesByCallId.get(targetCallId) ?? [];
    const existingSet = new Set(existing);
    const merged = [...existing, ...skillNames.filter((n) => !existingSet.has(n))];
    state.pendingSkillNamesByCallId.set(targetCallId, merged);
  }
  for (const name of skillNames) {
    state.pendingSkillNames.add(name);
  }
}

function markSkillNamesDelivered(state: SkillTriggersSessionState, names: Iterable<string>): void {
  const nameSet = new Set(names);
  for (const name of nameSet) {
    state.deliveredSkills.add(name);
    state.pendingSkillNames.delete(name);
  }
  for (const [cid, list] of state.pendingSkillNamesByCallId.entries()) {
    const remaining = list.filter((n) => !nameSet.has(n));
    if (remaining.length === 0) state.pendingSkillNamesByCallId.delete(cid);
    else state.pendingSkillNamesByCallId.set(cid, remaining);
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
 * rejects ranged reads (`offset`/`limit`), empty content, and truncated outputs.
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
  if (READ_TRUNCATION_MARKER_RE.test(combined)) return false;
  return true;
}

export function findSkillsMatchingReadPath(
  skills: readonly TriggeredSkill[],
  rawReadPath: string,
  cwd: string,
  homeDir = os.homedir(),
): TriggeredSkill[] {
  const normalized = expandHomePath(normalizeToolPath(rawReadPath), homeDir);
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
      out.push({ name, filePath: rawPath, scope });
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
    // Reserve at most 25% of the model's context window (approx 4 chars/token) for auto-loaded skills.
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
      pendingSkillNames: new Set<string>(),
      pendingSkillNamesByCallId: new Map<string, string[]>(),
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

  // Session lifecycle resets: session_start covers startup, reload, and session
  // switches (`new` | `resume` | `fork`); session_compact and session_tree clear
  // once-per-window deduplication so auto-loaded skills re-inject cleanly.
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

  // Match trigger-keywords on user prompts and flush any undelivered pending skills
  // queued from an earlier blocked/failed tool_call. Delivered via a display:false
  // turn message so the cached system prompt prefix stays byte-identical.
  pi.on("before_agent_start", async (event, ctx) => {
    if (isSubagent()) return;
    try {
      const state = getSessionState(ctx);
      // Refresh catalog once at turn start so edits, disables, and trust changes are reflected.
      const catalog = resolveCatalog(state, ctx, true);
      const catalogByName = new Map(catalog.map((s) => [s.name, s]));
      const matched: TriggeredSkill[] = [];
      const matchedNames = new Set<string>();

      // Re-validate queued skill names against the fresh catalog (honoring later opt-outs/deletes).
      if (state.pendingSkillNames.size > 0) {
        for (const name of state.pendingSkillNames) {
          if (state.deliveredSkills.has(name) || matchedNames.has(name)) continue;
          const liveSkill = catalogByName.get(name);
          if (!liveSkill) continue;
          matchedNames.add(liveSkill.name);
          matched.push(liveSkill);
        }
        state.pendingSkillNames.clear();
        state.pendingSkillNamesByCallId.clear();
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

  // Match trigger-tools / trigger-bash on tool_call and queue skill names for tool_result
  // (or next before_agent_start fallback if the call is blocked/aborted).
  pi.on("tool_call", async (event, ctx) => {
    if (isSubagent()) return;
    try {
      const state = getSessionState(ctx);
      const catalog = resolveCatalog(state, ctx, false);
      if (catalog.length === 0) return;

      const toolName = typeof (event as any)?.toolName === "string" ? (event as any).toolName : "";
      const input = (event as any)?.input as Record<string, unknown> | undefined;
      const matchedNames: string[] = [];
      for (const skill of catalog) {
        if (state.deliveredSkills.has(skill.name)) continue;
        if (matchSkillForTool(skill, toolName, input)) {
          matchedNames.push(skill.name);
        }
      }
      if (matchedNames.length === 0) return;

      const callId = typeof (event as any)?.toolCallId === "string" ? (event as any).toolCallId : "";
      const parentCallId = typeof (event as any)?.parentToolCallId === "string" ? (event as any).parentToolCallId : "";
      const targetCallId = parentCallId || callId;
      queuePendingSkillNamesForCall(state, targetCallId, matchedNames);
      log.debug("skills_matched_tool_call", {
        toolName,
        callId: callId || undefined,
        parentToolCallId: parentCallId || undefined,
        skills: matchedNames,
      });
    } catch (e: any) {
      log.warn("tool_call_failed", { error: String(e?.message ?? e).slice(0, 160) });
    }
  });

  // Deliver matched skills on tool_result (bubbling nested codemode calls up to the
  // parent tool_result) and deduplicate explicit full top-level `read` calls on SKILL.md.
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

      // Mutating tools or queued-skill delivery force a fresh catalog scan so mid-turn
      // disables, edits, or deletions take effect before delivery while read-only hot paths stay cached.
      const needsRefresh =
        MUTATING_CACHE_TOOLS.has(toolName) ||
        (Boolean(callId) && state.pendingSkillNamesByCallId.has(callId));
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

      // Re-validate queued names against the current catalog so later disables/deletes take effect.
      if (callId && state.pendingSkillNamesByCallId.has(callId)) {
        const queuedNames = state.pendingSkillNamesByCallId.get(callId) ?? [];
        state.pendingSkillNamesByCallId.delete(callId);
        for (const name of queuedNames) {
          if (state.deliveredSkills.has(name) || deliveredNames.has(name)) continue;
          const liveSkill = catalogByName.get(name);
          if (!liveSkill) {
            state.pendingSkillNames.delete(name);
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

      // Nested calls inside codemode must not mutate the raw tool return value
      // handed back to QuickJS: bubble matched skill names to the parent call instead.
      if (parentCallId) {
        queuePendingSkillNamesForCall(state, parentCallId, delivered.map((s) => s.name));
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
