/**
 * Opt-in mandatory skill gate (`require-before-work: true`, issue #2058).
 *
 * Skills that opt in via YAML frontmatter (`require-before-work: true`) must be
 * read completely (covering all instruction lines after frontmatter) in the
 * current session before work-starting tools (`edit`, `write`, `subagent`,
 * `TaskCreate`, `TaskBulkCreate`) or mutating `bash` commands are allowed to
 * proceed.
 */

import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../shared/logger.js";
import {
  getSkillInstructionLineRange,
  hasRequireBeforeWork,
  readFrontmatterBlock,
  REQUIRE_BEFORE_WORK_KEY,
} from "../shared/skill-frontmatter.js";
import {
  extractCommandSubstitutionsPreservingQuotes,
  maskQuotedRegions,
  READ_ONLY_COMMANDS,
  splitBashStatements,
  tokenize,
} from "./bash-policy.js";
import { expandHomePath } from "./restricted-folders.js";
import { skillsFromCommands, type RegisteredSkillInfo } from "./skill-maintenance.js";
import { realpathNearestExisting, resolveMainCheckoutRoot } from "./utils.js";

const log = createLogger("mandatory-skills");
const errMsg = (err: unknown): string => String((err as Error)?.message ?? err).slice(0, 200);

export {
  hasRequireBeforeWork,
  readFrontmatterBlock,
  readFrontmatterBlock as readFrontmatterPrefix,
  REQUIRE_BEFORE_WORK_KEY,
};

const FRONTMATTER_CACHE_MAX = 256;
const PENDING_READ_CALLS_MAX = 128;
const MAX_BASH_RECURSION_DEPTH = 4;

const WORK_STARTING_TOOLS = new Set(["edit", "write", "subagent", "TaskCreate", "TaskBulkCreate"]);
const SKILL_EDIT_TOOLS = new Set(["write", "edit", "multi_edit"]);

const SHOWING_LINES_NOTICE_RE = /\[Showing lines (\d+)-(\d+) of (\d+)(?: \([^)]+\))?\. Use offset=(\d+) to continue\.\]\s*$/;
const MORE_LINES_NOTICE_RE = /\[(\d+) more lines in file\. Use offset=(\d+) to continue\.\]\s*$/;
const LINE_EXCEEDS_LIMIT_NOTICE_RE = /\[Line \d+ is [^,]+, exceeds [^\]]+ limit\./;

const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

const EXTRA_READ_ONLY_COMMANDS = new Set([
  "pwd", "which", "whereis", "type", "stat", "file", "realpath", "readlink",
  "dirname", "basename", "tree", "du", "df", "id", "whoami", "uname", "date",
  "test", "[", "[[", "true", "false", "sort", "uniq", "cut", "tr", "paste",
  "nl", "rev", "diff", "cmp", "comm", "md5sum", "sha1sum", "sha256sum",
  "shasum", "cksum", "jq", "yq", "ps", "pgrep", "uptime", "printenv",
]);

const FIND_MUTATING_FLAGS = new Set([
  "-delete", "-exec", "-execdir", "-ok", "-okdir",
  "-fprint", "-fprint0", "-fprintf", "-fls",
]);

const GIT_GLOBAL_VALUE_FLAGS = new Set([
  "-C", "--git-dir", "--work-tree", "--namespace", "--super-prefix",
  "--list-cmds",
]);

const GIT_GLOBAL_INFO_FLAGS = new Set([
  "--version", "-v", "--help", "-h", "--html-path", "--man-path", "--info-path",
]);

const GIT_GLOBAL_BOOL_FLAGS = new Set([
  "-p", "--paginate", "-P", "--no-pager", "--bare", "--no-replace-objects",
  "--literal-pathspecs", "--glob-pathspecs", "--noglob-pathspecs",
  "--icase-pathspecs", "--no-optional-locks", "--no-lazy-fetch", "--no-advice",
]);

const GIT_READ_ONLY_SUBCOMMANDS = new Set([
  "status", "log", "diff", "show", "rev-parse", "rev-list", "ls-files",
  "ls-tree", "cat-file", "describe", "shortlog", "blame", "grep",
  "merge-base", "name-rev", "for-each-ref", "show-ref", "symbolic-ref",
  "check-ignore", "check-attr", "count-objects", "var", "version", "help",
]);

const GIT_CONFIG_READ_FLAGS = new Set([
  "--get", "--get-all", "--get-regexp", "--get-urlmatch", "--list", "-l",
]);

const GIT_CONFIG_MUTATING_FLAGS = new Set([
  "--add", "--replace-all", "--unset", "--unset-all", "--rename-section",
  "--remove-section", "--edit", "-e", "--set", "--set-all",
]);

const GH_READ_ONLY_PAIRS: Record<string, ReadonlySet<string>> = {
  auth: new Set(["status"]),
  pr: new Set(["view", "list", "status", "diff", "checks"]),
  issue: new Set(["view", "list", "status"]),
  repo: new Set(["view", "list"]),
  run: new Set(["view", "list"]),
  workflow: new Set(["list", "view"]),
};

interface FrontmatterCacheEntry {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  required: boolean;
}

export interface MandatorySkillEntry {
  name: string;
  filePath: string;
  realPath: string;
}

export type LineInterval = readonly [start: number, end: number];

const frontmatterCache = new Map<string, FrontmatterCacheEntry>();
let cacheGeneration = 0;

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

/** Check (with stat-validated caching) whether a skill file opts into `require-before-work: true`. */
export function isSkillRequireBeforeWork(
  filePath: string,
  opts?: { alreadyResolved?: boolean },
): boolean {
  const realPath = opts?.alreadyResolved
    ? filePath
    : (realpathNearestExisting(filePath) ?? path.resolve(filePath));
  try {
    const stat = fs.statSync(realPath);
    const cached = frontmatterCache.get(realPath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.ctimeMs === stat.ctimeMs && cached.size === stat.size) {
      return cached.required;
    }
    const required = hasRequireBeforeWork(readFrontmatterBlock(realPath));
    setBounded(
      frontmatterCache,
      realPath,
      { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size, required },
      FRONTMATTER_CACHE_MAX,
    );
    if (cached && cached.required !== required) {
      cacheGeneration += 1;
    }
    return required;
  } catch (err) {
    if (frontmatterCache.delete(realPath)) {
      cacheGeneration += 1;
    }
    log.warn("mandatory_skill_frontmatter_unreadable", { filePath, reason: errMsg(err) });
    return false;
  }
}

/** Clear the frontmatter stat cache and bump the cache generation. */
export function invalidateMandatorySkillsCache(): void {
  frontmatterCache.clear();
  cacheGeneration += 1;
}

/** Format the user-facing block reason listing unread mandatory skills. */
export function formatMandatorySkillBlockReason(unread: readonly MandatorySkillEntry[]): string {
  return `⛔ Mandatory skill not loaded yet: read ${unread.map((s) => `${s.filePath} (${s.name})`).join(", ")} first before editing, creating tasks, or delegating work.`;
}

// ── Partial-read line interval tracking ─────────────────────────────────────

/** Merge overlapping and adjacent (`nextStart <= prevEnd + 1`) 1-indexed line intervals. */
export function mergeLineIntervals(intervals: readonly LineInterval[]): Array<[number, number]> {
  const valid: Array<[number, number]> = [];
  for (const [s, e] of intervals) {
    if (!Number.isFinite(s) || !Number.isFinite(e)) continue;
    const start = Math.floor(s);
    const end = Math.floor(e);
    if (start < 1 || end < start) continue;
    valid.push([start, end]);
  }
  if (valid.length === 0) return [];
  valid.sort((a, b) => a[0] - b[0] || a[1] - b[1]);

  const merged: Array<[number, number]> = [valid[0]!];
  for (let i = 1; i < valid.length; i++) {
    const cur = valid[i]!;
    const prev = merged[merged.length - 1]!;
    if (cur[0] <= prev[1] + 1) {
      if (cur[1] > prev[1]) prev[1] = cur[1];
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

/** Return true iff the merged intervals fully cover `[start, end]` (inclusive). */
export function intervalsCoverRange(
  intervals: readonly LineInterval[],
  start: number,
  end: number,
): boolean {
  if (start > end) return true;
  const merged = mergeLineIntervals(intervals);
  return merged.some(([a, b]) => a <= start && b >= end);
}

// ── Strict read-only bash classification ────────────────────────────────────

function normalizeCommandName(raw: string): string | null {
  if (!raw) return null;
  if (!raw.includes("/")) return raw;
  // Allow only standard system binary paths so `./git` or `/tmp/ls` fails closed.
  if (/^\/(?:usr\/(?:local\/)?|opt\/homebrew\/)?bin\/[^/]+$/.test(raw)) {
    return path.posix.basename(raw);
  }
  return null;
}

/** Strip unquoted `#` comments, benign plumbing redirections, and input redirections so argv stays clean. */
function stripUnquotedPlumbing(stmt: string): string {
  let out = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < stmt.length; i++) {
    const ch = stmt[i]!;
    if (quote === "'") {
      out += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < stmt.length) {
        out += ch + stmt[i + 1]!;
        i++;
        continue;
      }
      out += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < stmt.length) {
      out += ch + stmt[i + 1]!;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === "#" && (i === 0 || stmt[i - 1] === " " || stmt[i - 1] === "\t")) {
      break;
    }

    const rest = stmt.slice(i);
    const dupMatch = /^\d*>&\d+(?=$|[\s;|&])/.exec(rest);
    if (dupMatch) {
      out += " ";
      i += dupMatch[0].length - 1;
      continue;
    }
    const devNullMatch = /^\d*(?:>{1,2}|&>|>\|\s*)\s*\/dev\/null(?=$|[\s;|&])/.exec(rest);
    if (devNullMatch) {
      out += " ";
      i += devNullMatch[0].length - 1;
      continue;
    }
    const inRedirMatch = /^\d*<(?!<)(?!&)(?!\()/.exec(rest);
    if (inRedirMatch) {
      out += " ";
      i += inRedirMatch[0].length;
      while (i < stmt.length && (stmt[i] === " " || stmt[i] === "\t")) i++;
      // Skip the input filename token (respecting quotes)
      let fQuote: "'" | '"' | null = null;
      while (i < stmt.length) {
        const fc = stmt[i]!;
        if (fQuote) {
          if (fQuote === '"' && fc === "\\" && i + 1 < stmt.length) {
            i += 2;
            continue;
          }
          if (fc === fQuote) fQuote = null;
          i++;
          continue;
        }
        if (fc === "'" || fc === '"') {
          fQuote = fc;
          i++;
          continue;
        }
        if (fc === "\\" && i + 1 < stmt.length) {
          i += 2;
          continue;
        }
        if (/[\s;|&]/.test(fc)) break;
        i++;
      }
      i--;
      continue;
    }

    out += ch;
  }
  return out;
}

function isReadOnlyFind(args: readonly string[]): boolean {
  return !args.some((arg) => FIND_MUTATING_FLAGS.has(arg));
}

const SED_NO_ARG_COMMANDS = new Set(["p", "P", "d", "D", "n", "N", "h", "H", "g", "G", "x", "=", "z", "F"]);
const SED_SAFE_S_FLAGS = /^[0-9gpiImM \t]$/;

function scanSedDelimited(script: string, start: number, delim: string, isRegex: boolean): number {
  let i = start;
  let inBracket = false;
  let bracketStart = -1;
  while (i < script.length) {
    const ch = script[i]!;
    if (ch === "\\" && i + 1 < script.length) {
      i += 2;
      continue;
    }
    if (isRegex) {
      if (inBracket) {
        if (
          ch === "[" &&
          i + 1 < script.length &&
          (script[i + 1] === ":" || script[i + 1] === "." || script[i + 1] === "=")
        ) {
          const closeIdx = script.indexOf(`${script[i + 1]!}]`, i + 2);
          if (closeIdx === -1) return -1;
          i = closeIdx + 2;
          continue;
        }
        if (ch === "]" && i > bracketStart) inBracket = false;
        i++;
        continue;
      }
      if (ch === "[") {
        inBracket = true;
        bracketStart = i + 1;
        if (bracketStart < script.length && script[bracketStart] === "^") bracketStart++;
        i++;
        continue;
      }
    }
    if (ch === delim) return i + 1;
    if (ch === "\n") return -1;
    i++;
  }
  return -1;
}

function isSafeSedScript(script: string): boolean {
  let i = 0;
  const len = script.length;

  const skipSpaces = (): void => {
    while (i < len && (script[i] === " " || script[i] === "\t")) i++;
  };

  const scanAddress = (): boolean => {
    skipSpaces();
    if (i >= len) return false;
    const ch = script[i]!;
    if (ch === "$") {
      i++;
      return true;
    }
    if (ch >= "0" && ch <= "9") {
      while (i < len && script[i]! >= "0" && script[i]! <= "9") i++;
      if (i < len && script[i] === "~") {
        i++;
        while (i < len && script[i]! >= "0" && script[i]! <= "9") i++;
      }
      return true;
    }
    if (ch === "/" || (ch === "\\" && i + 1 < len)) {
      const delim = ch === "/" ? "/" : script[i + 1]!;
      if (delim === "\n") return false;
      const next = scanSedDelimited(script, ch === "/" ? i + 1 : i + 2, delim, true);
      if (next === -1) return false;
      i = next;
      while (i < len && (script[i] === "I" || script[i] === "M")) i++;
      return true;
    }
    return false;
  };

  while (i < len) {
    skipSpaces();
    if (i >= len) break;

    const ch = script[i]!;
    if (ch === ";" || ch === "\n" || ch === "\r" || ch === "{" || ch === "}") {
      i++;
      continue;
    }
    if (ch === "#") {
      while (i < len && script[i] !== "\n") i++;
      continue;
    }

    if (scanAddress()) {
      skipSpaces();
      if (i < len && script[i] === ",") {
        i++;
        skipSpaces();
        if (i < len && (script[i] === "+" || script[i] === "~")) {
          i++;
          if (i >= len || script[i]! < "0" || script[i]! > "9") return false;
          while (i < len && script[i]! >= "0" && script[i]! <= "9") i++;
        } else if (!scanAddress()) {
          return false;
        }
      }
      skipSpaces();
      while (i < len && script[i] === "!") {
        i++;
        skipSpaces();
      }
    } else if (ch === "/" || ch === "\\") {
      return false;
    }

    if (i >= len) break;
    const cmd = script[i]!;
    if (cmd === "{" || cmd === "}" || cmd === ";" || cmd === "\n" || cmd === "\r") {
      i++;
      continue;
    }
    if (cmd === "#") {
      while (i < len && script[i] !== "\n") i++;
      continue;
    }

    if (cmd === "e" || cmd === "w" || cmd === "W") return false;

    if (cmd === "s") {
      i++;
      if (i >= len) return false;
      const delim = script[i]!;
      if (delim === "\n" || delim === "\\") return false;
      const afterPat = scanSedDelimited(script, i + 1, delim, true);
      if (afterPat === -1) return false;
      const afterRep = scanSedDelimited(script, afterPat, delim, false);
      if (afterRep === -1) return false;
      i = afterRep;
      while (i < len) {
        const fc = script[i]!;
        if (fc === ";" || fc === "\n" || fc === "\r" || fc === "}") break;
        if (!SED_SAFE_S_FLAGS.test(fc)) return false;
        i++;
      }
      continue;
    }

    if (cmd === "y") {
      i++;
      if (i >= len) return false;
      const delim = script[i]!;
      if (delim === "\n" || delim === "\\") return false;
      const afterSrc = scanSedDelimited(script, i + 1, delim, false);
      if (afterSrc === -1) return false;
      const afterDst = scanSedDelimited(script, afterSrc, delim, false);
      if (afterDst === -1) return false;
      i = afterDst;
      continue;
    }

    if (SED_NO_ARG_COMMANDS.has(cmd)) {
      i++;
      continue;
    }

    if (cmd === "q" || cmd === "Q" || cmd === "l") {
      i++;
      skipSpaces();
      while (i < len && script[i]! >= "0" && script[i]! <= "9") i++;
      continue;
    }

    if (cmd === ":" || cmd === "b" || cmd === "t" || cmd === "T" || cmd === "v") {
      i++;
      while (i < len && script[i] !== ";" && script[i] !== "\n" && script[i] !== "\r" && script[i] !== "}") i++;
      continue;
    }

    if (cmd === "r" || cmd === "R") {
      i++;
      while (i < len && script[i] !== "\n") i++;
      continue;
    }

    if (cmd === "a" || cmd === "i" || cmd === "c") {
      i++;
      while (i < len) {
        if (script[i] === "\\" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (script[i] === "\n") {
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    // Fail closed on unverified sed commands
    return false;
  }

  return true;
}

function isReadOnlySed(args: readonly string[]): boolean {
  const scripts: string[] = [];
  let firstPositional: string | undefined;
  let endOfOpts = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (endOfOpts) {
      if (firstPositional === undefined) firstPositional = arg;
      continue;
    }
    if (arg === "--") {
      endOfOpts = true;
      continue;
    }
    if (
      arg === "-i" || arg === "--in-place" || arg.startsWith("--in-place=") ||
      arg === "-f" || arg === "--file" || arg.startsWith("--file=")
    ) {
      return false;
    }
    if (arg === "-e" || arg === "--expression") {
      if (i + 1 >= args.length) return false;
      scripts.push(args[++i]!);
      continue;
    }
    if (arg.startsWith("--expression=")) {
      scripts.push(arg.slice("--expression=".length));
      continue;
    }
    if (arg === "--line-length") {
      if (i + 1 >= args.length) return false;
      i++;
      continue;
    }
    if (arg.startsWith("--")) {
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      for (let j = 1; j < arg.length; j++) {
        const ch = arg[j]!;
        if (ch === "i" || ch === "f") return false;
        if (ch === "e") {
          if (j + 1 < arg.length) {
            scripts.push(arg.slice(j + 1));
          } else {
            if (i + 1 >= args.length) return false;
            scripts.push(args[++i]!);
          }
          break;
        }
        if (ch === "l") {
          if (j + 1 === arg.length) {
            if (i + 1 >= args.length) return false;
            i++;
          }
          break;
        }
      }
      continue;
    }
    if (firstPositional === undefined) firstPositional = arg;
  }

  if (scripts.length === 0 && firstPositional !== undefined) {
    scripts.push(firstPositional);
  }
  return scripts.every(isSafeSedScript);
}

function isReadOnlyGitBranch(args: readonly string[]): boolean {
  let hasListFlag = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      return hasListFlag || i === args.length - 1;
    }
    if (arg === "-l" || arg === "--list") {
      hasListFlag = true;
      continue;
    }
    if (
      arg === "-a" || arg === "--all" ||
      arg === "-r" || arg === "--remotes" ||
      arg === "-v" || arg === "-vv" || arg === "--verbose" ||
      arg === "--show-current" ||
      arg === "-i" || arg === "--ignore-case" ||
      arg === "--color" || arg === "--no-color" ||
      arg === "--column" || arg === "--no-column" ||
      arg === "--abbrev" || arg === "--no-abbrev" ||
      arg.startsWith("--contains=") ||
      arg.startsWith("--no-contains=") ||
      arg.startsWith("--merged=") ||
      arg.startsWith("--no-merged=") ||
      arg.startsWith("--points-at=") ||
      arg.startsWith("--sort=") ||
      arg.startsWith("--format=") ||
      arg.startsWith("--color=") ||
      arg.startsWith("--abbrev=") ||
      arg.startsWith("--column=")
    ) {
      continue;
    }
    if (
      arg === "--contains" || arg === "--no-contains" ||
      arg === "--merged" || arg === "--no-merged" ||
      arg === "--points-at" || arg === "--sort" || arg === "--format"
    ) {
      if (i + 1 < args.length && !args[i + 1]!.startsWith("-")) i++;
      continue;
    }
    if (/^-[arvli]+$/.test(arg)) {
      if (arg.includes("l")) hasListFlag = true;
      continue;
    }
    if (arg.startsWith("-")) return false;
    if (!hasListFlag) return false;
  }
  return true;
}

function isReadOnlyGitTag(args: readonly string[]): boolean {
  let hasListOrVerify = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      return hasListOrVerify || i === args.length - 1;
    }
    if (arg === "-l" || arg === "--list" || arg === "-v" || arg === "--verify") {
      hasListOrVerify = true;
      continue;
    }
    if (arg === "-n" || /^-n\d+$/.test(arg)) {
      hasListOrVerify = true;
      if (arg === "-n" && i + 1 < args.length && /^\d+$/.test(args[i + 1]!)) i++;
      continue;
    }
    if (
      arg === "-i" || arg === "--ignore-case" ||
      arg === "--color" || arg === "--no-color" ||
      arg === "--column" || arg === "--no-column" ||
      arg.startsWith("--contains=") ||
      arg.startsWith("--no-contains=") ||
      arg.startsWith("--merged=") ||
      arg.startsWith("--no-merged=") ||
      arg.startsWith("--points-at=") ||
      arg.startsWith("--sort=") ||
      arg.startsWith("--format=") ||
      arg.startsWith("--color=") ||
      arg.startsWith("--column=")
    ) {
      continue;
    }
    if (
      arg === "--contains" || arg === "--no-contains" ||
      arg === "--merged" || arg === "--no-merged" ||
      arg === "--points-at" || arg === "--sort" || arg === "--format"
    ) {
      if (i + 1 < args.length && !args[i + 1]!.startsWith("-")) i++;
      continue;
    }
    if (arg.startsWith("-")) return false;
    if (!hasListOrVerify) return false;
  }
  return true;
}

function isReadOnlyGitRemote(args: readonly string[]): boolean {
  if (args.length === 0) return true;
  const first = args[0]!;
  if (first === "-v" || first === "--verbose") return args.length === 1;
  return first === "get-url" || first === "show";
}

function isReadOnlyGitConfig(args: readonly string[]): boolean {
  let hasExplicitReadFlag = false;
  let hasShowOrigin = false;
  let positionalCount = 0;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (GIT_CONFIG_MUTATING_FLAGS.has(arg)) return false;
    if (GIT_CONFIG_READ_FLAGS.has(arg)) {
      hasExplicitReadFlag = true;
      continue;
    }
    if (arg === "--show-origin" || arg === "--show-scope") {
      hasShowOrigin = true;
      continue;
    }
    if (arg === "-f" || arg === "--file" || arg === "--blob" || arg === "--type" || arg === "--default") {
      i++;
      continue;
    }
    if (arg.startsWith("-")) continue;
    positionalCount++;
  }
  if (hasExplicitReadFlag) return true;
  if (hasShowOrigin && positionalCount <= 1) return true;
  return false;
}

function isReadOnlyGitSymbolicRef(args: readonly string[]): boolean {
  let positional = 0;
  for (const arg of args) {
    if (arg === "-d" || arg === "--delete" || arg === "-m") return false;
    if (arg.startsWith("-")) continue;
    positional++;
  }
  return positional <= 1;
}

function isReadOnlyGit(args: readonly string[]): boolean {
  let i = 0;
  while (i < args.length && args[i]!.startsWith("-")) {
    const flag = args[i]!;
    if (GIT_GLOBAL_INFO_FLAGS.has(flag)) return true;
    if (GIT_GLOBAL_VALUE_FLAGS.has(flag)) {
      i += 2;
      continue;
    }
    if (
      GIT_GLOBAL_BOOL_FLAGS.has(flag) ||
      flag.startsWith("-C") ||
      flag.startsWith("--git-dir=") ||
      flag.startsWith("--work-tree=") ||
      flag.startsWith("--namespace=") ||
      flag.startsWith("--super-prefix=") ||
      flag.startsWith("--list-cmds=") ||
      flag.startsWith("--attr-source=")
    ) {
      i += 1;
      continue;
    }
    return false;
  }
  if (i >= args.length) return false;
  const sub = args[i]!;
  const subArgs = args.slice(i + 1);

  for (const arg of subArgs) {
    if (arg === "--") break;
    if (
      arg === "--output" || arg.startsWith("--output=") ||
      arg === "--ext-diff" ||
      arg === "--textconv" ||
      arg === "--open-files-in-pager" || arg.startsWith("--open-files-in-pager=") ||
      (sub === "grep" && (arg === "-O" || (arg.startsWith("-") && !arg.startsWith("--") && /^-[a-zA-Z]*O/.test(arg)))) ||
      (sub === "help" && (arg === "-w" || arg === "--web" || (arg.startsWith("-") && !arg.startsWith("--") && /^-[a-zA-Z]*w/.test(arg))))
    ) {
      return false;
    }
  }

  if (sub === "symbolic-ref") return isReadOnlyGitSymbolicRef(subArgs);
  if (GIT_READ_ONLY_SUBCOMMANDS.has(sub)) return true;
  if (sub === "branch") return isReadOnlyGitBranch(subArgs);
  if (sub === "tag") return isReadOnlyGitTag(subArgs);
  if (sub === "remote") return isReadOnlyGitRemote(subArgs);
  if (sub === "config") return isReadOnlyGitConfig(subArgs);
  return false;
}

function hasGhWebFlag(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === "--") break;
    if (arg === "-w" || arg === "--web") return true;
    if (arg.startsWith("-") && !arg.startsWith("--") && /^-[a-zA-Z]*w/.test(arg)) return true;
  }
  return false;
}

function isReadOnlyGh(args: readonly string[]): boolean {
  if (args.length === 0) return false;
  const sub = args[0]!;
  if (sub === "status" || sub === "search") return !hasGhWebFlag(args.slice(1));

  const allowedSecond = GH_READ_ONLY_PAIRS[sub];
  if (allowedSecond) {
    if (args.length < 2 || !allowedSecond.has(args[1]!)) return false;
    return !hasGhWebFlag(args.slice(2));
  }

  if (sub === "api") {
    for (let i = 1; i < args.length; i++) {
      const arg = args[i]!;
      if (arg === "--") break;
      if (arg === "-X" || arg === "--method") {
        const method = args[i + 1];
        if (!method || method.toUpperCase() !== "GET") return false;
        i++;
        continue;
      }
      if (arg.startsWith("--method=")) {
        if (arg.slice("--method=".length).toUpperCase() !== "GET") return false;
        continue;
      }
      if (arg.startsWith("-X") && arg.length > 2) {
        if (arg.slice(2).toUpperCase() !== "GET") return false;
        continue;
      }
      if (
        arg === "-f" || arg === "-F" ||
        arg === "--field" || arg === "--raw-field" || arg === "--input" ||
        arg.startsWith("--field=") || arg.startsWith("--raw-field=") || arg.startsWith("--input=") ||
        (arg.startsWith("-f") && arg.length > 2) ||
        (arg.startsWith("-F") && arg.length > 2)
      ) {
        return false;
      }
    }
    return true;
  }

  return false;
}

function isReadOnlyBuiltinCommand(cmd: string, args: readonly string[]): boolean {
  if (cmd === "rg") {
    for (const arg of args) {
      if (arg === "--") break;
      if (
        arg === "--pre" || arg.startsWith("--pre=") ||
        arg === "--pre-glob" || arg.startsWith("--pre-glob=") ||
        arg === "--generate" || arg.startsWith("--generate=")
      ) {
        return false;
      }
    }
    return true;
  }
  if (cmd === "ag" || cmd === "ack") {
    for (const arg of args) {
      if (arg === "--") break;
      if (arg === "--pager" || arg.startsWith("--pager=")) return false;
    }
    return true;
  }
  if (cmd === "less" || cmd === "more") {
    for (const arg of args) {
      if (arg === "--") break;
      if (arg.startsWith("+")) return false;
      if (
        arg === "-o" || arg === "-O" || arg === "-k" ||
        arg === "--log-file" || arg.startsWith("--log-file=") ||
        arg === "--LOG-FILE" || arg.startsWith("--LOG-FILE=") ||
        arg === "--lesskey-file" || arg.startsWith("--lesskey-file=")
      ) {
        return false;
      }
      if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 1 && /[oOk]/.test(arg.slice(1))) {
        return false;
      }
    }
    return true;
  }
  return true;
}

function isReadOnlyExtraCommand(cmd: string, args: readonly string[]): boolean {
  if (cmd === "tree") {
    for (const arg of args) {
      if (arg === "--") break;
      if (arg === "-o" || arg === "--output" || arg.startsWith("--output=")) return false;
      if (arg.startsWith("-") && !arg.startsWith("--") && /^-[a-zA-Z]*o/.test(arg)) return false;
    }
    return true;
  }
  if (cmd === "sort") {
    for (const arg of args) {
      if (arg === "--") break;
      if (
        arg === "-o" || arg === "--output" || arg.startsWith("--output=") ||
        arg === "--compress-program" || arg.startsWith("--compress-program=")
      ) {
        return false;
      }
      if (arg.startsWith("-") && !arg.startsWith("--") && /^-[a-zA-Z]*o/.test(arg)) return false;
    }
    return true;
  }
  if (cmd === "uniq") {
    let positional = 0;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (arg === "--") {
        positional += args.length - i - 1;
        break;
      }
      if (arg === "-") {
        positional++;
        continue;
      }
      if (
        arg === "-f" || arg === "--skip-fields" ||
        arg === "-s" || arg === "--skip-chars" ||
        arg === "-w" || arg === "--check-chars"
      ) {
        i++;
        continue;
      }
      if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 2) {
        for (let j = 1; j < arg.length; j++) {
          const ch = arg[j]!;
          if (ch === "f" || ch === "s" || ch === "w") {
            if (j + 1 === arg.length) i++;
            break;
          }
        }
        continue;
      }
      if (arg.startsWith("-")) continue;
      positional++;
    }
    return positional <= 1;
  }
  if (cmd === "yq") {
    for (const arg of args) {
      if (arg === "--") break;
      if (arg === "-i" || arg === "--inplace" || arg.startsWith("--inplace=")) return false;
      if (arg.startsWith("-") && !arg.startsWith("--") && /^-[a-zA-Z]*i/.test(arg)) return false;
    }
    return true;
  }
  if (cmd === "date") {
    for (const arg of args) {
      if (arg === "--") break;
      if (arg === "-s" || arg === "--set" || arg.startsWith("--set=")) return false;
    }
    return true;
  }
  return true;
}

function isReadOnlyStatement(stmt: string): boolean {
  let masked = maskQuotedRegions(stmt).replace(/(^|[ \t])#[^\n]*$/, "$1");
  if (!masked.trim()) return true;

  // Strip ONLY benign plumbing redirections (fd dups & /dev/null targets)
  masked = masked
    .replace(/\d*>&\d+(?=$|[\s;|&])/g, " ")
    .replace(/\d*(?:>{1,2}|&>|>\|\s*)\s*\/dev\/null(?=$|[\s;|&])/g, " ");

  if (masked.includes(">")) return false;

  const cleaned = stripUnquotedPlumbing(stmt).trim();
  if (!cleaned) return true;

  const tokens = tokenize(cleaned);
  let idx = 0;

  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (tok === "!" || ENV_ASSIGN_RE.test(tok)) {
      idx++;
      continue;
    }
    break;
  }
  if (idx >= tokens.length) return true;

  // Unwrap transparent wrappers (`rtk`, `env`, `timeout`, `nice`, `nohup`, `command`, `builtin`)
  while (idx < tokens.length) {
    const cmd = normalizeCommandName(tokens[idx]!);
    if (!cmd) return false;

    if (cmd === "rtk") {
      idx++;
      let sawEndOfOpts = false;
      while (idx < tokens.length && tokens[idx]!.startsWith("-") && tokens[idx] !== "-") {
        if (tokens[idx] === "--") {
          sawEndOfOpts = true;
          idx++;
          break;
        }
        idx++;
      }
      if (!sawEndOfOpts && idx < tokens.length && (tokens[idx] === "proxy" || tokens[idx] === "bypass")) {
        idx++;
        while (idx < tokens.length && tokens[idx]!.startsWith("-") && tokens[idx] !== "-") {
          if (tokens[idx] === "--") {
            idx++;
            break;
          }
          idx++;
        }
      }
      if (idx >= tokens.length) return false;
      continue;
    }

    if (cmd === "env") {
      idx++;
      while (idx < tokens.length && tokens[idx]!.startsWith("-") && tokens[idx] !== "-") {
        const flag = tokens[idx]!;
        if (flag === "--") {
          idx++;
          break;
        }
        if (
          flag === "-S" || flag === "--split-string" ||
          flag.startsWith("--split-string=") || /^-[a-zA-Z]*S/.test(flag)
        ) {
          return false;
        }
        if (flag === "-u" || flag === "--unset" || flag === "-C" || flag === "--chdir") {
          idx += 2;
          continue;
        }
        if (
          flag === "-i" || flag === "--ignore-environment" ||
          flag === "-0" || flag === "--null" ||
          flag === "-v" || flag === "--debug" ||
          flag.startsWith("--unset=") || flag.startsWith("--chdir=") ||
          /^-[i0v]+$/.test(flag)
        ) {
          idx++;
          continue;
        }
        return false;
      }
      while (idx < tokens.length && ENV_ASSIGN_RE.test(tokens[idx]!)) idx++;
      if (idx >= tokens.length) return true; // bare `env` (prints environment)
      continue;
    }

    if (cmd === "timeout") {
      idx++;
      while (idx < tokens.length && tokens[idx]!.startsWith("-") && tokens[idx] !== "-") {
        const flag = tokens[idx]!;
        if (flag === "--") {
          idx++;
          break;
        }
        if (flag === "-k" || flag === "--kill-after" || flag === "-s" || flag === "--signal") {
          idx += 2;
          continue;
        }
        if (
          flag === "--preserve-status" || flag === "--foreground" ||
          flag === "-v" || flag === "--verbose" ||
          flag.startsWith("--kill-after=") || flag.startsWith("--signal=") ||
          /^-[ks].+/.test(flag)
        ) {
          idx++;
          continue;
        }
        return false;
      }
      // Consume duration operand
      if (idx >= tokens.length) return false;
      idx++;
      if (idx >= tokens.length) return false;
      continue;
    }

    if (cmd === "nice") {
      idx++;
      while (idx < tokens.length && tokens[idx]!.startsWith("-") && tokens[idx] !== "-") {
        const flag = tokens[idx]!;
        if (flag === "--") {
          idx++;
          break;
        }
        if (flag === "-n" || flag === "--adjustment") {
          idx += 2;
          continue;
        }
        if (flag.startsWith("--adjustment=") || /^-n?-?\d+$/.test(flag)) {
          idx++;
          continue;
        }
        return false;
      }
      if (idx >= tokens.length) return false;
      continue;
    }

    if (cmd === "nohup") {
      idx++;
      if (tokens[idx] === "--") idx++;
      if (idx >= tokens.length) return false;
      continue;
    }

    if (cmd === "command") {
      idx++;
      let isLookupOnly = false;
      while (idx < tokens.length && tokens[idx]!.startsWith("-") && tokens[idx] !== "-") {
        const flag = tokens[idx]!;
        if (flag === "--") {
          idx++;
          break;
        }
        if (/^-[pvV]+$/.test(flag)) {
          if (/[vV]/.test(flag)) isLookupOnly = true;
          idx++;
          continue;
        }
        return false;
      }
      if (isLookupOnly) return true;
      if (idx >= tokens.length) return false;
      continue;
    }

    if (cmd === "builtin") {
      idx++;
      if (tokens[idx] === "--") idx++;
      if (idx >= tokens.length) return false;
      continue;
    }

    const args = tokens.slice(idx + 1);
    if (READ_ONLY_COMMANDS.has(cmd)) return isReadOnlyBuiltinCommand(cmd, args);
    if (EXTRA_READ_ONLY_COMMANDS.has(cmd)) return isReadOnlyExtraCommand(cmd, args);
    if (cmd === "find") return isReadOnlyFind(args);
    if (cmd === "sed") return isReadOnlySed(args);
    if (cmd === "git") return isReadOnlyGit(args);
    if (cmd === "gh") return isReadOnlyGh(args);
    return false;
  }

  return false;
}

/**
 * Strictly classify whether a bash command is read-only (fail closed).
 *
 * Rejects output redirections (except descriptor dups and `/dev/null`), output
 * process substitutions `>(...)`, mutating command substitutions, shells/eval/xargs/tee,
 * mutating `find`/`sed`/`git`/`gh` invocations, and any unknown command.
 */
export function isReadOnlyBashCommand(command: string, depth = 0): boolean {
  if (!command || !command.trim()) return true;
  if (depth > MAX_BASH_RECURSION_DEPTH) return false;

  const maskedFull = maskQuotedRegions(command);
  if (/>\s*\(/.test(maskedFull)) return false;

  const substitutions = extractCommandSubstitutionsPreservingQuotes(command);
  for (const sub of substitutions) {
    if (!isReadOnlyBashCommand(sub, depth + 1)) return false;
  }

  // Unquoted heredocs expand substitutions even inside single quotes.
  if (/(?:^|[\s;|&])<<-?[ \t]*[^'"\\\s<]/.test(maskedFull)) {
    const heredocSubs = extractCommandSubstitutionsPreservingQuotes(command, false);
    for (const sub of heredocSubs) {
      if (!isReadOnlyBashCommand(sub, depth + 1)) return false;
    }
  }

  const statements = splitBashStatements(command);
  for (const stmt of statements) {
    if (!isReadOnlyStatement(stmt)) return false;
  }
  return true;
}

// ── Path & tool-result helpers ──────────────────────────────────────────────

function pathFromInput(input: unknown): string | null {
  const args = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
  for (const key of ["path", "file_path", "filePath"]) {
    if (typeof args[key] === "string" && args[key].trim() !== "") return args[key] as string;
  }
  return null;
}

function finiteNumberFromInput(input: unknown, key: string): number | undefined {
  const args = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
  const val = args[key];
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function extractToolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (item && typeof item === "object" && (item as any).type === "text" && typeof (item as any).text === "string") {
      parts.push((item as any).text);
    }
  }
  return parts.join("\n");
}

function resolveDeliveredReadRange(opts: {
  details: unknown;
  resultText: string;
  offset: number | undefined;
  limit: number | undefined;
  fileTotalLines: number;
}): { interval: [number, number] | null; totalLines: number } {
  let totalLines = Math.max(1, opts.fileTotalLines);
  const startLine = opts.offset !== undefined && opts.offset >= 1 ? Math.floor(opts.offset) : 1;

  // 1. Structured truncation details from Pi's read tool
  const trunc = (opts.details as any)?.truncation;
  if (trunc && typeof trunc === "object") {
    if (typeof trunc.totalLines === "number" && Number.isFinite(trunc.totalLines)) {
      totalLines = Math.max(totalLines, Math.floor(trunc.totalLines));
    }
    if (trunc.firstLineExceedsLimit === true) {
      return { interval: null, totalLines };
    }
    if (trunc.truncated === true && typeof trunc.outputLines === "number" && Number.isFinite(trunc.outputLines)) {
      const outLines = Math.floor(trunc.outputLines);
      return {
        interval: outLines > 0 ? [startLine, startLine + outLines - 1] : null,
        totalLines,
      };
    }
  }

  // 2. Continuation / truncation notices embedded in result text
  if (opts.resultText) {
    if (LINE_EXCEEDS_LIMIT_NOTICE_RE.test(opts.resultText)) {
      return { interval: null, totalLines };
    }
    const showing = SHOWING_LINES_NOTICE_RE.exec(opts.resultText);
    if (showing) {
      const s = Number(showing[1]);
      const e = Number(showing[2]);
      const reportedTotal = Number(showing[3]);
      totalLines = Math.max(totalLines, reportedTotal);
      return { interval: e >= s && s >= 1 ? [s, e] : null, totalLines };
    }
    const more = MORE_LINES_NOTICE_RE.exec(opts.resultText);
    if (more) {
      const remaining = Number(more[1]);
      const nextOffset = Number(more[2]);
      const endLine = nextOffset - 1;
      totalLines = Math.max(totalLines, endLine + remaining);
      return { interval: endLine >= startLine ? [startLine, endLine] : null, totalLines };
    }
  }

  // 3. Input offset/limit fallback
  if (opts.limit !== undefined) {
    const limitInt = Math.floor(opts.limit);
    if (limitInt <= 0) return { interval: null, totalLines };
    const endLine = Math.min(totalLines, startLine + limitInt - 1);
    return { interval: endLine >= startLine ? [startLine, endLine] : null, totalLines };
  }

  return {
    interval: startLine <= totalLines ? [startLine, totalLines] : null,
    totalLines,
  };
}

function resolveCanonicalTarget(rawTarget: string, cwd: string): string {
  const abs = path.resolve(cwd, expandHomePath(rawTarget));
  return realpathNearestExisting(abs) ?? abs;
}

function isStrictlyUnder(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isUnderProjectTmpDir(canonicalTarget: string, cwd: string): boolean {
  const realCwd = realpathNearestExisting(cwd) ?? path.resolve(cwd);
  const cwdTmpRaw = path.join(realCwd, ".pi", "tmp");
  const cwdTmp = realpathNearestExisting(cwdTmpRaw) ?? cwdTmpRaw;
  if (isStrictlyUnder(cwdTmp, canonicalTarget)) return true;

  const mainRoot = resolveMainCheckoutRoot(cwd);
  const realMainRoot = realpathNearestExisting(mainRoot) ?? path.resolve(mainRoot);
  if (realMainRoot === realCwd) return false;
  const mainTmpRaw = path.join(realMainRoot, ".pi", "tmp");
  const mainTmp = realpathNearestExisting(mainTmpRaw) ?? mainTmpRaw;
  return isStrictlyUnder(mainTmp, canonicalTarget);
}

// ── Extension hook registration ─────────────────────────────────────────────

interface PendingReadCall {
  target: string;
  cwd: string;
  offset?: number;
  limit?: number;
}

/** Register the opt-in mandatory skill gate on the orchestrator extension API. */
export function registerMandatorySkills(pi: ExtensionAPI): void {
  if (process.env.PI_SUBAGENT_CHILD === "1") {
    log.debug("mandatory_skills_skipped_subagent_child");
    return;
  }

  const loadedRealPaths = new Set<string>();
  const readIntervalsByRealPath = new Map<string, Array<[number, number]>>();
  const pendingReadCalls = new Map<string, PendingReadCall>();

  let hasSuccessfulDiscovery = false;
  let cachedMandatorySkills: MandatorySkillEntry[] = [];
  let mandatoryCacheDirty = true;
  let lastObservedCacheGen = -1;
  let lastRawCommands: unknown = null;
  let lastCommandsFingerprint: string | null = null;
  let lastLiveSkills: RegisteredSkillInfo[] = [];

  const getMandatorySkills = (): MandatorySkillEntry[] => {
    let commands: unknown[];
    try {
      if (typeof pi.getCommands !== "function") {
        log.warn("mandatory_skills_commands_unavailable", { reason: "getCommands is not a function" });
        return hasSuccessfulDiscovery ? cachedMandatorySkills : [];
      }
      commands = pi.getCommands();
    } catch (err) {
      log.warn("mandatory_skills_commands_failed", {
        reason: errMsg(err),
        retainedCount: hasSuccessfulDiscovery ? cachedMandatorySkills.length : 0,
      });
      return hasSuccessfulDiscovery ? cachedMandatorySkills : [];
    }

    const cacheFresh = !mandatoryCacheDirty && lastObservedCacheGen === cacheGeneration && hasSuccessfulDiscovery;

    if (cacheFresh && commands === lastRawCommands) {
      return cachedMandatorySkills;
    }

    let fp = "";
    for (const cmd of commands as ReadonlyArray<{
      name?: string;
      source?: string;
      sourceInfo?: { path?: string; scope?: string; origin?: string };
    }>) {
      if (cmd?.source !== "skill") continue;
      fp += `${cmd.name ?? ""}\0${cmd.sourceInfo?.path ?? ""}\0${cmd.sourceInfo?.scope ?? ""}\0${cmd.sourceInfo?.origin ?? ""}\n`;
    }

    if (cacheFresh && fp === lastCommandsFingerprint) {
      lastRawCommands = commands;
      return cachedMandatorySkills;
    }

    const skills =
      hasSuccessfulDiscovery && fp === lastCommandsFingerprint
        ? lastLiveSkills
        : skillsFromCommands(commands as any);

    lastRawCommands = commands;
    lastCommandsFingerprint = fp;
    lastLiveSkills = skills;

    const byRealPath = new Map<string, MandatorySkillEntry>();
    for (const skill of skills) {
      const realPath = realpathNearestExisting(skill.filePath) ?? path.resolve(skill.filePath);
      if (byRealPath.has(realPath)) continue;
      if (!isSkillRequireBeforeWork(realPath, { alreadyResolved: true })) continue;
      byRealPath.set(realPath, { name: skill.name, filePath: skill.filePath, realPath });
    }

    cachedMandatorySkills = [...byRealPath.values()].sort((a, b) => a.name.localeCompare(b.name));
    hasSuccessfulDiscovery = true;
    mandatoryCacheDirty = false;
    lastObservedCacheGen = cacheGeneration;
    log.debug("mandatory_skills_refreshed", {
      totalSkills: skills.length,
      mandatoryCount: cachedMandatorySkills.length,
    });
    return cachedMandatorySkills;
  };

  const resetSessionState = (reason: string, invalidateCaches: boolean): void => {
    const previouslyLoaded = loadedRealPaths.size;
    loadedRealPaths.clear();
    readIntervalsByRealPath.clear();
    pendingReadCalls.clear();
    if (invalidateCaches) {
      hasSuccessfulDiscovery = false;
      cachedMandatorySkills = [];
      mandatoryCacheDirty = true;
      lastObservedCacheGen = -1;
      lastRawCommands = null;
      lastCommandsFingerprint = null;
      lastLiveSkills = [];
      invalidateMandatorySkillsCache();
    }
    if (previouslyLoaded > 0) {
      log.info("mandatory_skills_session_reset", { reason, previouslyLoaded });
    } else {
      log.debug("mandatory_skills_session_reset", { reason, previouslyLoaded });
    }
  };

  pi.on("session_start", (event) => {
    const reason =
      typeof (event as any)?.reason === "string" && (event as any).reason
        ? `session_start:${(event as any).reason}`
        : "session_start";
    resetSessionState(reason, true);
  });
  pi.on("session_compact", () => resetSessionState("session_compact", false));
  pi.on("session_tree", () => resetSessionState("session_tree", false));
  pi.on("session_shutdown", () => resetSessionState("session_shutdown", true));
  pi.on("turn_start", () => {
    mandatoryCacheDirty = true;
  });

  pi.on("tool_call", (event, ctx) => {
    if (process.env.PI_SUBAGENT_CHILD === "1") return;

    const toolName = String((event as any)?.toolName ?? "");
    if (toolName !== "read" && toolName !== "bash" && !WORK_STARTING_TOOLS.has(toolName)) return;

    const mandatory = getMandatorySkills();
    if (mandatory.length === 0) return;

    const cwd = typeof ctx?.cwd === "string" && ctx.cwd ? ctx.cwd : process.cwd();

    if (toolName === "read") {
      const toolCallId = typeof (event as any)?.toolCallId === "string" ? (event as any).toolCallId : "";
      const target = pathFromInput((event as any)?.input);
      if (toolCallId && target) {
        setBounded(
          pendingReadCalls,
          toolCallId,
          {
            target,
            cwd,
            offset: finiteNumberFromInput((event as any)?.input, "offset"),
            limit: finiteNumberFromInput((event as any)?.input, "limit"),
          },
          PENDING_READ_CALLS_MAX,
        );
      }
      return undefined;
    }

    const unread = mandatory.filter((s) => !loadedRealPaths.has(s.realPath));
    if (unread.length === 0) return undefined;

    if (toolName === "bash") {
      const args = (
        typeof (event as any)?.input === "object" && (event as any)?.input !== null ? (event as any).input : {}
      ) as Record<string, unknown>;
      const command = typeof args.command === "string" ? args.command : "";
      if (isReadOnlyBashCommand(command)) {
        return undefined;
      }
      log.info("mandatory_skill_gate_blocked", { toolName, unread: unread.map((s) => s.name) });
      return { block: true, reason: formatMandatorySkillBlockReason(unread) };
    }

    if (toolName === "write" || toolName === "edit") {
      const target = pathFromInput((event as any)?.input);
      if (target) {
        const canonicalTarget = resolveCanonicalTarget(target, cwd);
        if (toolName === "write" && isUnderProjectTmpDir(canonicalTarget, cwd)) {
          log.debug("mandatory_skill_gate_allowed_tmp_write", { target: canonicalTarget });
          return undefined;
        }
        if (mandatory.some((s) => s.realPath === canonicalTarget)) {
          log.debug("mandatory_skill_gate_allowed_skill_edit", { toolName, target: canonicalTarget });
          return undefined;
        }
      }
    }

    log.info("mandatory_skill_gate_blocked", { toolName, unread: unread.map((s) => s.name) });
    return { block: true, reason: formatMandatorySkillBlockReason(unread) };
  });

  pi.on("tool_result", (event, ctx) => {
    if (process.env.PI_SUBAGENT_CHILD === "1") return;

    const toolCallId = typeof (event as any)?.toolCallId === "string" ? (event as any).toolCallId : "";
    const pending = toolCallId ? pendingReadCalls.get(toolCallId) : undefined;
    if (toolCallId) pendingReadCalls.delete(toolCallId);

    const toolName = String((event as any)?.toolName ?? "");

    if (SKILL_EDIT_TOOLS.has(toolName)) {
      if ((event as any)?.isError === true) return;
      const target = pathFromInput((event as any)?.input);
      if (!target) return;
      const trimmedTarget = target.trim();
      const cleanTarget = trimmedTarget.startsWith("@") && trimmedTarget.length > 1 ? trimmedTarget.slice(1) : trimmedTarget;
      if (path.basename(cleanTarget) === "SKILL.md") {
        mandatoryCacheDirty = true;
        const cwd = typeof ctx?.cwd === "string" && ctx.cwd ? ctx.cwd : process.cwd();
        const canonicalTarget = resolveCanonicalTarget(cleanTarget, cwd);
        frontmatterCache.delete(canonicalTarget);
        readIntervalsByRealPath.delete(canonicalTarget);
        log.debug("mandatory_skills_cache_dirty_on_skill_edit", { toolName, target: canonicalTarget });
      }
      return;
    }

    if (toolName !== "read") return;

    if ((event as any)?.isError === true) {
      log.debug("mandatory_skill_read_error_ignored", { toolCallId, target: pending?.target ?? null });
      return;
    }

    const target = pathFromInput((event as any)?.input) ?? pending?.target ?? null;
    if (!target) return;

    const mandatory = getMandatorySkills();
    if (mandatory.length === 0) return;

    const cwd = typeof ctx?.cwd === "string" && ctx.cwd ? ctx.cwd : pending?.cwd || process.cwd();
    const trimmed = target.trim();
    const candidates = [resolveCanonicalTarget(target, cwd)];
    if (trimmed.startsWith("@") && trimmed.length > 1) {
      candidates.push(resolveCanonicalTarget(trimmed.slice(1), cwd));
    }

    const matched = mandatory.find((s) => candidates.includes(s.realPath));
    if (!matched) return;

    const range = getSkillInstructionLineRange(matched.realPath) ?? {
      totalLines: 1,
      bodyStartLine: 1,
      bodyEndLine: 1,
    };
    const offset = finiteNumberFromInput((event as any)?.input, "offset") ?? pending?.offset;
    const limit = finiteNumberFromInput((event as any)?.input, "limit") ?? pending?.limit;
    const resultText = extractToolResultText((event as any)?.content);

    const { interval: delivered, totalLines } = resolveDeliveredReadRange({
      details: (event as any)?.details,
      resultText,
      offset,
      limit,
      fileTotalLines: range.totalLines,
    });
    const requiredEnd = totalLines > range.totalLines ? totalLines : range.bodyEndLine;

    if (!delivered) {
      log.debug("mandatory_skill_partial_read", {
        skill: matched.name,
        realPath: matched.realPath,
        delivered: null,
        covered: readIntervalsByRealPath.get(matched.realPath) ?? [],
        required: [range.bodyStartLine, requiredEnd],
      });
      return;
    }

    const existing = readIntervalsByRealPath.get(matched.realPath) ?? [];
    const merged = mergeLineIntervals([...existing, delivered]);
    readIntervalsByRealPath.set(matched.realPath, merged);

    if (intervalsCoverRange(merged, range.bodyStartLine, requiredEnd)) {
      loadedRealPaths.add(matched.realPath);
      log.info("mandatory_skill_loaded", {
        skill: matched.name,
        realPath: matched.realPath,
        bodyStartLine: range.bodyStartLine,
        requiredEnd,
      });
    } else {
      log.debug("mandatory_skill_partial_read", {
        skill: matched.name,
        realPath: matched.realPath,
        delivered,
        covered: merged,
        required: [range.bodyStartLine, requiredEnd],
      });
    }
  });
}
