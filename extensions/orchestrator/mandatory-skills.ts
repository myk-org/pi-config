/**
 * Opt-in mandatory skill gate (`require-before-work: true`, issue #2058).
 *
 * Skills that opt in via YAML frontmatter (`require-before-work: true`) must be
 * in the model's context (delivered by the gate with its first refusal, or read
 * completely, covering all instruction lines after frontmatter) in the current
 * session before work-starting tools (`edit`, `write`, `subagent`,
 * `TaskCreate`, `TaskBulkCreate`) or work-starting `bash` commands (issue/PR/MR
 * creation, git branch/worktree creation, git commit, git push) are allowed to
 * proceed.
 */

import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../shared/logger.js";
import { setDelegatedTaskGuard } from "../shared/delegated-task-guard.js";
import { sendSystemNote } from "../shared/system-note.js";
import {
  getSkillInstructionLineRange,
  hasRequireBeforeWork,
  parseRequireBeforeWorkMode,
  readFrontmatterBlock,
  REQUIRE_BEFORE_WORK_KEY,
  type RequireBeforeWorkMode,
} from "../shared/skill-frontmatter.js";
import {
  extractCommandSubstitutionsPreservingQuotes,
  stripHeredocBodiesPreservingOpeners,
} from "./bash-policy.js";
import { asBashCall } from "./background-command.js";
import { expandHomePath } from "./restricted-folders.js";
import { skillsFromCommands, type RegisteredSkillInfo } from "./skill-maintenance.js";
import { realpathNearestExisting, resolveMainCheckoutRoot } from "./utils.js";

const log = createLogger("mandatory-skills");
const errMsg = (err: unknown): string => String((err as Error)?.message ?? err).slice(0, 200);

export {
  hasRequireBeforeWork,
  parseRequireBeforeWorkMode,
  readFrontmatterBlock,
  readFrontmatterBlock as readFrontmatterPrefix,
  REQUIRE_BEFORE_WORK_KEY,
  type RequireBeforeWorkMode,
};

const FRONTMATTER_CACHE_MAX = 256;
const PENDING_READ_CALLS_MAX = 128;
/** A longer skill is left to the `read` tool, which returns it in parts. */
const MAX_DELIVERED_SKILL_BYTES = 48_000;
const SKILL_MESSAGE_TYPE = "mandatory-skill";
const MAX_BASH_RECURSION_DEPTH = 6;

const WORK_STARTING_TOOLS = new Set(["edit", "write", "subagent", "TaskCreate", "TaskBulkCreate"]);
const SKILL_EDIT_TOOLS = new Set(["write", "edit", "multi_edit"]);

const SHOWING_LINES_NOTICE_RE = /\[Showing lines (\d+)-(\d+) of (\d+)(?: \([^)]+\))?\. Use offset=(\d+) to continue\.\]\s*$/;
const MORE_LINES_NOTICE_RE = /\[(\d+) more lines in file\. Use offset=(\d+) to continue\.\]\s*$/;
const LINE_EXCEEDS_LIMIT_NOTICE_RE = /\[Line \d+ is [^,]+, exceeds [^\]]+ limit\./;

const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

function isNonMainSession(): boolean {
  return process.env.PI_SUBAGENT_CHILD === "1" || process.env.PI_COMS_SUPERVISED_PEER === "1";
}

const SHELL_INTERPRETERS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
const STATEMENT_PREFIX_KEYWORDS = new Set(["!", "{", "if", "then", "elif", "else", "while", "until", "do"]);
const SUDO_VALUE_FLAGS = new Set(["-u", "-g", "-C", "-D", "-R", "-T", "-h", "-p", "-r", "-t", "-U"]);
const XARGS_VALUE_FLAGS = new Set([
  "-a", "-d", "-E", "-I", "-L", "-n", "-P", "-s",
  "--arg-file", "--delimiter", "--eof", "--replace", "--max-lines", "--max-args", "--max-procs", "--max-chars",
]);
const SHELL_VALUE_OPTIONS = new Set(["-o", "+o", "-O", "+O", "--option", "--rcfile", "--init-file"]);
const FIND_EXEC_FLAGS = new Set(["-exec", "-execdir", "-ok", "-okdir"]);

const GIT_GLOBAL_VALUE_FLAGS = new Set([
  "-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix",
  "--exec-path", "--config-env", "--list-cmds", "--attr-source",
]);
const GIT_BRANCH_NON_CREATE_FLAGS = new Set([
  "-l", "--list", "-d", "-D", "--delete", "-a", "--all", "-r", "--remotes",
  "-v", "-vv", "--verbose", "--show-current", "--contains", "--no-contains",
  "--merged", "--no-merged", "--points-at", "--edit-description",
  "--unset-upstream", "-u", "--set-upstream-to", "--sort", "--format",
]);
const GIT_BRANCH_VALUE_FLAGS = new Set([
  "--contains", "--no-contains", "--merged", "--no-merged", "--points-at",
  "-u", "--set-upstream-to", "--sort", "--format", "--color", "--column", "--abbrev",
]);
const GIT_BRANCH_NON_CREATE_PREFIXES = [
  "--contains=", "--no-contains=", "--merged=", "--no-merged=",
  "--points-at=", "--set-upstream-to=", "--sort=", "--format=",
];
const GIT_COMMIT_VALUE_FLAGS = new Set([
  "-m", "--message", "-F", "--file", "-C", "--reuse-message", "-c", "--reedit-message",
  "-t", "--template", "--author", "--date", "--trailer", "--fixup", "--squash",
  "--cleanup", "--pathspec-from-file",
]);
const GIT_PUSH_VALUE_FLAGS = new Set(["-o", "--push-option", "--repo", "--receive-pack", "--exec"]);
const GIT_WORKTREE_ADD_VALUE_FLAGS = new Set(["-b", "-B", "--reason"]);
const FORGE_CREATE_VALUE_FLAGS = new Set([
  "-t", "--title", "-b", "--body", "-d", "--description", "-F", "--body-file",
  "-l", "--label", "-a", "--assignee", "-r", "--reviewer", "-m", "--milestone",
  "-p", "--project", "-R", "--repo", "-T", "--template", "-B", "--base", "-H", "--head",
  "-s", "--source-branch", "--target-branch", "--match-head-commit", "--subject",
  "--branch", "--search", "--state", "--limit", "--json", "--jq", "--hostname",
  "--recover", "--cleanup", "--author",
]);
const GH_ISSUE_PUBLISH_VERBS = new Set(["create", "new"]);
const GH_PR_PUBLISH_VERBS = new Set([
  "create", "new", "merge", "review", "edit", "close", "reopen", "ready", "comment",
]);
const GLAB_ISSUE_PUBLISH_VERBS = new Set(["create", "new"]);
const GLAB_MR_PUBLISH_VERBS = new Set([
  "create", "new", "merge", "approve", "note", "close", "reopen", "update",
]);

interface FrontmatterCacheEntry {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  mode: RequireBeforeWorkMode;
}

export interface MandatorySkillEntry {
  name: string;
  filePath: string;
  realPath: string;
  /** `undefined` (legacy callers) is treated as `"work"`. */
  mode?: RequireBeforeWorkMode;
}

export type LineInterval = readonly [start: number, end: number];

const frontmatterCache = new Map<string, FrontmatterCacheEntry>();
let cacheGeneration = 0;

interface MandatorySkillsReloadSnapshot {
  loadedRealPaths: string[];
  readIntervals: Array<[string, Array<[number, number]>]>;
}

interface MandatorySkillsReloadStore {
  current: MandatorySkillsReloadSnapshot | null;
  pending: MandatorySkillsReloadSnapshot | null;
}

// Survives `ctx.reload()` (module re-evaluation) so deploy reloads can restore
// read coverage in the replacement extension instance.
const RELOAD_STATE = Symbol.for("pi-config.mandatorySkillsReloadState");

function reloadStore(): MandatorySkillsReloadStore {
  const g = globalThis as unknown as Record<symbol, unknown>;
  const existing = g[RELOAD_STATE];
  if (existing && typeof existing === "object") {
    return existing as MandatorySkillsReloadStore;
  }
  const store: MandatorySkillsReloadStore = { current: null, pending: null };
  g[RELOAD_STATE] = store;
  return store;
}

/** Test hook: drop any in-process reload snapshot so tests stay isolated. */
export function clearMandatorySkillsReloadState(): void {
  const store = reloadStore();
  store.current = null;
  store.pending = null;
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

/** Resolve a skill's `require-before-work` mode (with stat-validated caching). */
export function isSkillRequireBeforeWorkMode(
  filePath: string,
  opts?: { alreadyResolved?: boolean },
): RequireBeforeWorkMode {
  const realPath = opts?.alreadyResolved
    ? filePath
    : (realpathNearestExisting(filePath) ?? path.resolve(filePath));
  try {
    const stat = fs.statSync(realPath);
    const cached = frontmatterCache.get(realPath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.ctimeMs === stat.ctimeMs && cached.size === stat.size) {
      return cached.mode;
    }
    const mode = parseRequireBeforeWorkMode(readFrontmatterBlock(realPath));
    setBounded(
      frontmatterCache,
      realPath,
      { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size, mode },
      FRONTMATTER_CACHE_MAX,
    );
    if (cached && cached.mode !== mode) {
      cacheGeneration += 1;
    }
    return mode;
  } catch (err) {
    if (frontmatterCache.delete(realPath)) {
      cacheGeneration += 1;
    }
    log.warn("mandatory_skill_frontmatter_unreadable", { filePath, reason: errMsg(err) });
    return null;
  }
}

/** Check (with stat-validated caching) whether a skill file opts into any `require-before-work` gate. */
export function isSkillRequireBeforeWork(
  filePath: string,
  opts?: { alreadyResolved?: boolean },
): boolean {
  return isSkillRequireBeforeWorkMode(filePath, opts) !== null;
}

/** Clear the frontmatter stat cache and bump the cache generation. */
export function invalidateMandatorySkillsCache(): void {
  frontmatterCache.clear();
  cacheGeneration += 1;
}

/** Format the user-facing block reason listing unread mandatory skills. */
export function formatMandatorySkillBlockReason(
  unread: readonly MandatorySkillEntry[],
  mode: "work" | "pr" = "work",
): string {
  const action =
    mode === "pr"
      ? "before publishing PRs/issues"
      : "before editing, creating tasks, or delegating work";
  return `⛔ Mandatory skill not loaded yet: read ${unread.map((s) => `${s.filePath} (${s.name})`).join(", ")} first ${action}.`;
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

// ── Positive work-starting bash detection (quote- & escape-aware) ───────────

function skipLineContinuation(s: string, i: number): number {
  if (s[i] !== "\\") return 0;
  if (s[i + 1] === "\n") return 2;
  if (s[i + 1] === "\r" && s[i + 2] === "\n") return 3;
  return 0;
}

function scanAnsiCQuoteEnd(s: string, openQuoteIdx: number): number {
  let i = openQuoteIdx + 1;
  while (i < s.length) {
    if (s[i] === "\\" && i + 1 < s.length) {
      i += 2;
      continue;
    }
    if (s[i] === "'") return i;
    i++;
  }
  return s.length - 1;
}

function scanSubstParenEnd(s: string, openParenIdx: number, depth = 0): number {
  if (depth > MAX_BASH_RECURSION_DEPTH * 4) return s.length - 1;
  let parens = 1;
  let i = openParenIdx + 1;
  while (i < s.length) {
    const ch = s[i]!;
    if (ch === "\\" && i + 1 < s.length) {
      i += 2;
      continue;
    }
    if (ch === "$" && s[i + 1] === "'") {
      i = scanAnsiCQuoteEnd(s, i + 1) + 1;
      continue;
    }
    if (ch === "'") {
      const close = s.indexOf("'", i + 1);
      i = close === -1 ? s.length : close + 1;
      continue;
    }
    if (ch === '"') {
      i = scanDoubleQuoteEnd(s, i, depth + 1) + 1;
      continue;
    }
    if (ch === "(") parens++;
    else if (ch === ")") {
      parens--;
      if (parens === 0) return i;
    }
    i++;
  }
  return s.length - 1;
}

function scanDoubleQuoteEnd(s: string, openQuoteIdx: number, depth = 0): number {
  let i = openQuoteIdx + 1;
  while (i < s.length) {
    const ch = s[i]!;
    if (ch === "\\") {
      const cont = skipLineContinuation(s, i);
      i += cont > 0 ? cont : Math.min(2, s.length - i);
      continue;
    }
    if (ch === "$" && s[i + 1] === "(") {
      i = scanSubstParenEnd(s, i + 1, depth + 1) + 1;
      continue;
    }
    if (ch === '"') return i;
    i++;
  }
  return s.length - 1;
}

/** Split a bash command into statements, splitting only on unquoted separators. */
function splitQuotedStatements(input: string): string[] {
  const statements: string[] = [];
  let current = "";
  let atCommandStart = true;
  let subshellDepth = 0;
  let prevSepOrSpace = true;

  const flush = (): void => {
    const trimmed = current.trim();
    if (trimmed) statements.push(trimmed);
    current = "";
    atCommandStart = true;
    prevSepOrSpace = true;
  };

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (ch === "\\") {
      const cont = skipLineContinuation(input, i);
      if (cont > 0) {
        i += cont - 1;
        continue;
      }
      current += input.slice(i, i + 2);
      i++;
      atCommandStart = false;
      prevSepOrSpace = false;
      continue;
    }
    if (ch === "#" && prevSepOrSpace) {
      const nl = input.indexOf("\n", i);
      if (nl === -1) break;
      i = nl - 1;
      continue;
    }
    if (ch === "$" && input[i + 1] === "'") {
      const end = scanAnsiCQuoteEnd(input, i + 1);
      current += input.slice(i, end + 1);
      i = end;
      atCommandStart = false;
      prevSepOrSpace = false;
      continue;
    }
    if (ch === "'") {
      const close = input.indexOf("'", i + 1);
      const end = close === -1 ? input.length - 1 : close;
      current += input.slice(i, end + 1);
      i = end;
      atCommandStart = false;
      prevSepOrSpace = false;
      continue;
    }
    if (ch === '"') {
      const end = scanDoubleQuoteEnd(input, i);
      current += input.slice(i, end + 1);
      i = end;
      atCommandStart = false;
      prevSepOrSpace = false;
      continue;
    }
    if ((ch === "$" || ch === "<" || ch === ">") && input[i + 1] === "(") {
      const end = scanSubstParenEnd(input, i + 1);
      current += input.slice(i, end + 1);
      i = end;
      atCommandStart = false;
      prevSepOrSpace = false;
      continue;
    }
    if ((ch === ">" && (input[i + 1] === "&" || input[i + 1] === "|")) || (ch === "<" && input[i + 1] === "&")) {
      current += input.slice(i, i + 2);
      i++;
      atCommandStart = false;
      prevSepOrSpace = false;
      continue;
    }
    if (ch === "&" && input[i + 1] === ">") {
      const len = input[i + 2] === ">" ? 3 : 2;
      current += input.slice(i, i + len);
      i += len - 1;
      atCommandStart = false;
      prevSepOrSpace = false;
      continue;
    }
    if (ch === "\n" || ch === "\r" || ch === ";") {
      flush();
      continue;
    }
    if ((ch === "&" && input[i + 1] === "&") || (ch === "|" && (input[i + 1] === "|" || input[i + 1] === "&"))) {
      flush();
      i++;
      continue;
    }
    if (ch === "|" || ch === "&") {
      flush();
      continue;
    }
    if (ch === "(" && atCommandStart && input[i + 1] !== "(") {
      subshellDepth++;
      current += " ";
      atCommandStart = true;
      prevSepOrSpace = true;
      continue;
    }
    if (ch === ")" && subshellDepth > 0) {
      subshellDepth--;
      current += " ";
      atCommandStart = false;
      prevSepOrSpace = true;
      continue;
    }
    if (ch === ")" && subshellDepth === 0) {
      // Unquoted `)` outside a subshell closes a `case` pattern arm before its command.
      flush();
      continue;
    }
    if (ch === " " || ch === "\t") {
      current += ch;
      if (current.trim() === "!") atCommandStart = true;
      prevSepOrSpace = true;
      continue;
    }
    current += ch;
    atCommandStart = false;
    prevSepOrSpace = false;
  }

  flush();
  return statements;
}

/** Quote- and escape-aware tokenizer for a single statement, stripping redirections. */
function tokenizeStatement(stmt: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let has = false;
  let skipNextRedirTarget = false;

  const pushToken = (): void => {
    if (!has) return;
    if (skipNextRedirTarget) skipNextRedirTarget = false;
    else tokens.push(current);
    current = "";
    has = false;
  };

  for (let i = 0; i < stmt.length; i++) {
    const ch = stmt[i]!;
    if (ch === "\\") {
      const cont = skipLineContinuation(stmt, i);
      if (cont > 0) {
        i += cont - 1;
        continue;
      }
      if (i + 1 < stmt.length) {
        current += stmt[i + 1]!;
        has = true;
        i++;
      }
      continue;
    }
    if (ch === "#" && !has) break;

    if (ch === "$" && stmt[i + 1] === "'") {
      has = true;
      const end = scanAnsiCQuoteEnd(stmt, i + 1);
      for (let j = i + 2; j < end; j++) {
        if (stmt[j] === "\\" && j + 1 < end) {
          current += stmt[j + 1]!;
          j++;
        } else {
          current += stmt[j]!;
        }
      }
      i = end;
      continue;
    }
    if (ch === "'") {
      const close = stmt.indexOf("'", i + 1);
      const end = close === -1 ? stmt.length : close;
      current += stmt.slice(i + 1, end);
      has = true;
      i = end;
      continue;
    }
    if (ch === '"' || (ch === "$" && stmt[i + 1] === '"')) {
      has = true;
      if (ch === "$") i++;
      i++;
      while (i < stmt.length) {
        const dc = stmt[i]!;
        if (dc === "\\") {
          const cont = skipLineContinuation(stmt, i);
          if (cont > 0) {
            i += cont;
            continue;
          }
          if (i + 1 < stmt.length) {
            const next = stmt[i + 1]!;
            if (next === '"' || next === "\\" || next === "$" || next === "`") {
              current += next;
              i += 2;
              continue;
            }
          }
          current += "\\";
          i++;
          continue;
        }
        if (dc === '"') break;
        current += dc;
        i++;
      }
      continue;
    }
    if (!has || /^\d+$/.test(current)) {
      const rest = stmt.slice(i);
      const dupMatch = /^(?:>&|<&)\d+-?(?=$|\s)/.exec(rest);
      if (dupMatch) {
        current = "";
        has = false;
        i += dupMatch[0].length - 1;
        continue;
      }
      const redirMatch = /^(?:&>>|&>|>>|>\||<<<|<>|>|<)/.exec(rest);
      if (redirMatch) {
        current = "";
        has = false;
        i += redirMatch[0].length - 1;
        skipNextRedirTarget = true;
        continue;
      }
    }
    if (/\s/.test(ch)) {
      pushToken();
      continue;
    }
    current += ch;
    has = true;
  }

  pushToken();
  return tokens;
}

function hasHelpOrVersionFlag(args: readonly string[], valueFlags: ReadonlySet<string>): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") return false;
    if (arg === "--help" || arg === "-h" || arg === "--version" || arg === "-V") return true;
    if (valueFlags.has(arg)) i++;
  }
  return false;
}

function isWorkStartingGitBranch(subArgs: readonly string[]): boolean {
  let nonCreating = false;
  let positionalCount = 0;
  let endOfOpts = false;

  for (let j = 0; j < subArgs.length; j++) {
    const arg = subArgs[j]!;
    if (endOfOpts) {
      positionalCount++;
      continue;
    }
    if (arg === "--") {
      endOfOpts = true;
      continue;
    }
    if (arg === "--help" || arg === "-h" || arg === "--version" || arg === "-V") return false;
    if (
      GIT_BRANCH_NON_CREATE_FLAGS.has(arg) ||
      GIT_BRANCH_NON_CREATE_PREFIXES.some((prefix) => arg.startsWith(prefix)) ||
      (arg.startsWith("-") && !arg.startsWith("--") && /^-[a-zA-Z]*[ldDarv]/.test(arg))
    ) {
      nonCreating = true;
      if (GIT_BRANCH_VALUE_FLAGS.has(arg)) j++;
      continue;
    }
    if (GIT_BRANCH_VALUE_FLAGS.has(arg)) {
      j++;
      continue;
    }
    if (arg.startsWith("-")) continue;
    positionalCount++;
  }
  return !nonCreating && positionalCount >= 1;
}

function resolveGitSubcommand(args: readonly string[]): { sub: string; subArgs: string[] } | null {
  let i = 0;
  while (i < args.length && args[i]!.startsWith("-") && args[i] !== "-") {
    const flag = args[i]!;
    if (flag === "--") {
      i++;
      break;
    }
    if (flag === "--help" || flag === "-h" || flag === "--version" || flag === "-v") return null;
    if (GIT_GLOBAL_VALUE_FLAGS.has(flag)) {
      i += 2;
      continue;
    }
    i++;
  }
  if (i >= args.length) return null;
  return { sub: args[i]!, subArgs: args.slice(i + 1) };
}

function isWorkStartingGit(args: readonly string[]): boolean {
  const resolved = resolveGitSubcommand(args);
  if (!resolved) return false;
  const { sub, subArgs } = resolved;

  if (sub === "commit") {
    return !hasHelpOrVersionFlag(subArgs, GIT_COMMIT_VALUE_FLAGS);
  }
  if (sub === "push") {
    return !hasHelpOrVersionFlag(subArgs, GIT_PUSH_VALUE_FLAGS);
  }
  if (sub === "branch") {
    return isWorkStartingGitBranch(subArgs);
  }
  if (sub === "worktree") {
    let j = 0;
    while (j < subArgs.length && subArgs[j]!.startsWith("-")) {
      const flag = subArgs[j]!;
      if (flag === "--help" || flag === "-h" || flag === "--version" || flag === "-V") return false;
      j++;
    }
    return subArgs[j] === "add" && !hasHelpOrVersionFlag(subArgs.slice(j + 1), GIT_WORKTREE_ADD_VALUE_FLAGS);
  }
  if (sub === "checkout") {
    let createsBranch = false;
    for (let j = 0; j < subArgs.length; j++) {
      const arg = subArgs[j]!;
      if (arg === "--") break;
      if (arg === "--help" || arg === "-h" || arg === "--version" || arg === "-V") return false;
      if (arg === "-b" || arg === "-B" || arg === "--orphan") {
        if (subArgs[j + 1] === "--help" || subArgs[j + 1] === "-h") return false;
        createsBranch = true;
        j++;
        continue;
      }
      if (arg === "-t" || arg === "--track" || arg.startsWith("--track=") || /^-[bB].+/.test(arg)) {
        createsBranch = true;
      }
    }
    return createsBranch;
  }
  if (sub === "switch") {
    let createsBranch = false;
    for (let j = 0; j < subArgs.length; j++) {
      const arg = subArgs[j]!;
      if (arg === "--") break;
      if (arg === "--help" || arg === "-h" || arg === "--version" || arg === "-V") return false;
      if (arg === "-c" || arg === "-C" || arg === "--create" || arg === "--force-create" || arg === "--orphan") {
        if (subArgs[j + 1] === "--help" || subArgs[j + 1] === "-h") return false;
        createsBranch = true;
        j++;
        continue;
      }
      if (
        arg === "-t" ||
        arg === "--track" ||
        arg.startsWith("--track=") ||
        arg.startsWith("--create=") ||
        arg.startsWith("--force-create=") ||
        /^-[cC].+/.test(arg)
      ) {
        createsBranch = true;
      }
    }
    return createsBranch;
  }
  return false;
}

/** `pr` mode hard-blocks only `git push` (never branch/commit/worktree). */
function isPrWorkStartingGit(args: readonly string[]): boolean {
  const resolved = resolveGitSubcommand(args);
  if (!resolved || resolved.sub !== "push") return false;
  return !hasHelpOrVersionFlag(resolved.subArgs, GIT_PUSH_VALUE_FLAGS);
}

function resolveForgeInvocation(cmd: "gh" | "glab", args: readonly string[]): { noun: string; verb: string; rest: string[] } | null {
  let i = 0;
  while (i < args.length && args[i]!.startsWith("-")) {
    const flag = args[i]!;
    if (flag === "--help" || flag === "-h" || flag === "--version" || flag === "-V") return null;
    if (flag === "-R" || flag === "--repo") {
      i += 2;
      continue;
    }
    i++;
  }
  const noun = args[i];
  const verb = args[i + 1];
  if (!noun || !verb) return null;
  return { noun, verb, rest: args.slice(i + 2) };
}

function isWorkStartingForge(cmd: "gh" | "glab", args: readonly string[]): boolean {
  const invocation = resolveForgeInvocation(cmd, args);
  if (!invocation) return false;
  const { noun, verb, rest } = invocation;
  const isCreateVerb = verb === "create" || verb === "new";
  const matches =
    cmd === "gh"
      ? (noun === "issue" || noun === "pr") && isCreateVerb
      : (noun === "issue" || noun === "mr") && isCreateVerb;
  if (!matches) return false;
  return !hasHelpOrVersionFlag(rest, FORGE_CREATE_VALUE_FLAGS);
}

/** `pr` mode hard-blocks only issue/PR/MR publishing actions. */
function isPrWorkStartingForge(cmd: "gh" | "glab", args: readonly string[]): boolean {
  const invocation = resolveForgeInvocation(cmd, args);
  if (!invocation) return false;
  const { noun, verb, rest } = invocation;
  const matches =
    cmd === "gh"
      ? (noun === "issue" && GH_ISSUE_PUBLISH_VERBS.has(verb)) ||
        (noun === "pr" && GH_PR_PUBLISH_VERBS.has(verb))
      : (noun === "issue" && GLAB_ISSUE_PUBLISH_VERBS.has(verb)) ||
        (noun === "mr" && GLAB_MR_PUBLISH_VERBS.has(verb));
  if (!matches) return false;
  return !hasHelpOrVersionFlag(rest, FORGE_CREATE_VALUE_FLAGS);
}

function resolveUnwrappedCommand(initialTokens: readonly string[]): { cmd: string; args: string[] } | null {
  let tokens = [...initialTokens];
  let idx = 0;
  let splitExpansions = 0;

  while (idx < tokens.length) {
    while (idx < tokens.length) {
      const tok = tokens[idx]!;
      if (STATEMENT_PREFIX_KEYWORDS.has(tok) || ENV_ASSIGN_RE.test(tok)) {
        idx++;
        continue;
      }
      break;
    }
    if (idx >= tokens.length) return null;

    const raw = tokens[idx]!;
    const cmd = raw.includes("/") ? path.posix.basename(raw) : raw;
    if (!cmd) return null;

    if (cmd === "time") {
      idx++;
      while (idx < tokens.length && tokens[idx]!.startsWith("-") && tokens[idx] !== "-") {
        if (tokens[idx] === "--") {
          idx++;
          break;
        }
        idx++;
      }
      continue;
    }

    if (cmd === "rtk") {
      idx++;
      let sawEnd = false;
      while (idx < tokens.length && tokens[idx]!.startsWith("-") && tokens[idx] !== "-") {
        if (tokens[idx] === "--") {
          sawEnd = true;
          idx++;
          break;
        }
        idx++;
      }
      if (!sawEnd && idx < tokens.length && (tokens[idx] === "proxy" || tokens[idx] === "bypass")) {
        idx++;
        while (idx < tokens.length && tokens[idx]!.startsWith("-") && tokens[idx] !== "-") {
          if (tokens[idx] === "--") {
            idx++;
            break;
          }
          idx++;
        }
      }
      continue;
    }

    if (cmd === "env") {
      idx++;
      let replacedTokens = false;
      while (idx < tokens.length && tokens[idx]!.startsWith("-") && tokens[idx] !== "-") {
        const flag = tokens[idx]!;
        if (flag === "--") {
          idx++;
          break;
        }
        if (flag === "-S" || flag === "--split-string" || flag.startsWith("--split-string=")) {
          const splitStr = flag.includes("=") ? flag.slice(flag.indexOf("=") + 1) : tokens[idx + 1];
          const nextIdx = flag.includes("=") ? idx + 1 : idx + 2;
          if (splitStr && splitExpansions < MAX_BASH_RECURSION_DEPTH) {
            splitExpansions++;
            tokens = [...tokenizeStatement(splitStr), ...tokens.slice(nextIdx)];
            idx = 0;
            replacedTokens = true;
            break;
          }
          idx = nextIdx;
          continue;
        }
        if (flag === "-u" || flag === "--unset" || flag === "-C" || flag === "--chdir" || flag === "-P") {
          idx += 2;
          continue;
        }
        idx++;
      }
      if (replacedTokens) continue;
      while (idx < tokens.length && ENV_ASSIGN_RE.test(tokens[idx]!)) idx++;
      continue;
    }

    if (cmd === "sudo") {
      idx++;
      while (idx < tokens.length && tokens[idx]!.startsWith("-") && tokens[idx] !== "-") {
        const flag = tokens[idx]!;
        if (flag === "--") {
          idx++;
          break;
        }
        if (SUDO_VALUE_FLAGS.has(flag)) {
          idx += 2;
          continue;
        }
        idx++;
      }
      while (idx < tokens.length && ENV_ASSIGN_RE.test(tokens[idx]!)) idx++;
      continue;
    }

    if (cmd === "doas") {
      idx++;
      while (idx < tokens.length && tokens[idx]!.startsWith("-") && tokens[idx] !== "-") {
        const flag = tokens[idx]!;
        if (flag === "--") {
          idx++;
          break;
        }
        if (flag === "-u") {
          idx += 2;
          continue;
        }
        idx++;
      }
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
        idx++;
      }
      idx++; // duration operand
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
        idx++;
      }
      continue;
    }

    if (cmd === "stdbuf") {
      idx++;
      while (idx < tokens.length && tokens[idx]!.startsWith("-") && tokens[idx] !== "-") {
        const flag = tokens[idx]!;
        if (flag === "--") {
          idx++;
          break;
        }
        if (flag === "-i" || flag === "-o" || flag === "-e") {
          idx += 2;
          continue;
        }
        idx++;
      }
      continue;
    }

    if (cmd === "xargs") {
      idx++;
      while (idx < tokens.length && tokens[idx]!.startsWith("-") && tokens[idx] !== "-") {
        const flag = tokens[idx]!;
        if (flag === "--") {
          idx++;
          break;
        }
        if (XARGS_VALUE_FLAGS.has(flag)) {
          idx += 2;
          continue;
        }
        idx++;
      }
      continue;
    }

    if (cmd === "exec") {
      idx++;
      while (idx < tokens.length && tokens[idx]!.startsWith("-") && tokens[idx] !== "-") {
        const flag = tokens[idx]!;
        if (flag === "--") {
          idx++;
          break;
        }
        if (flag === "-a") {
          idx += 2;
          continue;
        }
        idx++;
      }
      continue;
    }

    if (cmd === "nohup" || cmd === "builtin") {
      idx++;
      if (tokens[idx] === "--") idx++;
      continue;
    }

    if (cmd === "command") {
      idx++;
      while (idx < tokens.length && tokens[idx]!.startsWith("-") && tokens[idx] !== "-") {
        const flag = tokens[idx]!;
        if (flag === "--") {
          idx++;
          break;
        }
        if (/^-[pvV]+$/.test(flag) && /[vV]/.test(flag)) return null;
        idx++;
      }
      continue;
    }

    return { cmd, args: tokens.slice(idx + 1) };
  }

  return null;
}

function extractShellDashCScript(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (arg === "-c" || (arg.startsWith("-") && !arg.startsWith("--") && /^-[a-zA-Z]*c/.test(arg))) {
      return args[i + 1] ?? null;
    }
    if (SHELL_VALUE_OPTIONS.has(arg)) {
      i++;
      continue;
    }
    if (!arg.startsWith("-") && !arg.startsWith("+")) break;
  }
  return null;
}

interface ResolvedCommand {
  cmd: string;
  args: string[];
}

/**
 * Resolve a statement to the command(s) it actually executes. In addition to
 * transparent wrappers/launchers, `find -exec/-execdir/-ok/-okdir` runs its
 * nested command, so each such nested command is returned as a candidate.
 */
function resolveCommandCandidates(tokens: readonly string[], depth = 0): ResolvedCommand[] {
  const resolved = resolveUnwrappedCommand([...tokens]);
  if (!resolved) return [];
  if (resolved.cmd !== "find" || depth >= MAX_BASH_RECURSION_DEPTH) return [resolved];

  const candidates: ResolvedCommand[] = [];
  for (let i = 0; i < resolved.args.length; i++) {
    if (!FIND_EXEC_FLAGS.has(resolved.args[i]!)) continue;
    const nested: string[] = [];
    for (let j = i + 1; j < resolved.args.length; j++) {
      const tok = resolved.args[j]!;
      if (tok === ";" || tok === "+") break;
      nested.push(tok);
    }
    if (nested.length > 0) {
      candidates.push(...resolveCommandCandidates(nested, depth + 1));
    }
  }
  return candidates.length > 0 ? candidates : [resolved];
}

function isWorkStartingResolved(resolved: ResolvedCommand, depth: number): boolean {
  const { cmd, args } = resolved;

  if (cmd === "git") return isWorkStartingGit(args);
  if (cmd === "gh" || cmd === "glab") return isWorkStartingForge(cmd, args);
  if (cmd === "eval") {
    const script = args.join(" ").trim();
    return script ? isWorkStartingBashCommand(script, depth + 1) : false;
  }
  if (SHELL_INTERPRETERS.has(cmd)) {
    const script = extractShellDashCScript(args);
    return script ? isWorkStartingBashCommand(script, depth + 1) : false;
  }
  return false;
}

function isPrWorkStartingResolved(resolved: ResolvedCommand, depth: number): boolean {
  const { cmd, args } = resolved;

  if (cmd === "git") return isPrWorkStartingGit(args);
  if (cmd === "gh" || cmd === "glab") return isPrWorkStartingForge(cmd, args);
  if (cmd === "eval") {
    const script = args.join(" ").trim();
    return script ? isPrWorkStartingBashCommand(script, depth + 1) : false;
  }
  if (SHELL_INTERPRETERS.has(cmd)) {
    const script = extractShellDashCScript(args);
    return script ? isPrWorkStartingBashCommand(script, depth + 1) : false;
  }
  return false;
}

function isWorkStartingStatement(stmt: string, depth: number): boolean {
  return resolveCommandCandidates(tokenizeStatement(stmt)).some((resolved) =>
    isWorkStartingResolved(resolved, depth),
  );
}

/** `pr`-mode statement predicate: only issue/PR/MR publishing and `git push`. */
function isPrWorkStartingStatement(stmt: string, depth: number): boolean {
  return resolveCommandCandidates(tokenizeStatement(stmt)).some((resolved) =>
    isPrWorkStartingResolved(resolved, depth),
  );
}

type BashStatementPredicate = (stmt: string, depth: number) => boolean;

/** Shared quote-aware traversal for work- and PR-scoped bash gate predicates. */
function someBashCommand(
  command: string,
  depth: number,
  predicate: BashStatementPredicate,
  logEvent: string,
): boolean {
  if (!command || !command.trim()) return false;
  if (depth > MAX_BASH_RECURSION_DEPTH) return false;

  const { stripped, expandedSubs, heredocs } = stripHeredocBodiesPreservingOpeners(command, {
    omitMatchedOpeners: true,
  });
  const substitutions = [...expandedSubs, ...extractCommandSubstitutionsPreservingQuotes(stripped)];

  for (const sub of substitutions) {
    if (someBashCommand(sub, depth + 1, predicate, logEvent)) {
      log.debug(logEvent, { via: "substitution", depth });
      return true;
    }
  }

  for (const hd of heredocs) {
    if (!hd.body.trim()) continue;
    const openerHasShell = splitQuotedStatements(hd.openerLine).some((s) => {
      const resolved = resolveUnwrappedCommand(tokenizeStatement(s));
      return resolved !== null && SHELL_INTERPRETERS.has(resolved.cmd);
    });
    if (openerHasShell && someBashCommand(hd.body, depth + 1, predicate, logEvent)) {
      log.debug(logEvent, { via: "heredoc_shell", depth });
      return true;
    }
  }

  for (const stmt of splitQuotedStatements(stripped)) {
    if (predicate(stmt, depth)) {
      log.debug(logEvent, { via: "statement", depth });
      return true;
    }
  }

  return false;
}

/**
 * Positive-only check for concrete work-starting `bash` commands gated by
 * `require-before-work: work` skills.
 *
 * Returns `true` ONLY when a statement (or command substitution / shell script) invokes:
 * - Issue/PR/MR creation: `gh issue create|new`, `gh pr create|new`,
 *   `glab issue create|new`, `glab mr create|new`
 * - Git branch/worktree/commit/push work: `git branch <name>`, `git checkout -b/-B/--orphan/-t/--track`,
 *   `git switch -c/-C/--create/--force-create/--orphan`, `git worktree add`,
 *   `git commit`, `git push`
 *
 * Unrelated CLIs, read-only tools, quoted arguments, and `--help`/`--version`
 * queries always return `false`.
 */
export function isWorkStartingBashCommand(command: string, depth = 0): boolean {
  return someBashCommand(command, depth, isWorkStartingStatement, "mandatory_skills_work_starting_bash");
}

/**
 * `pr`-mode bash gate: hard-block only PR/issue publishing actions.
 *
 * - `gh issue create|new`, `gh pr create|new|merge|review|edit|close|reopen|ready|comment`
 * - `glab issue create|new`, `glab mr create|new|merge|approve|note|close|reopen|update`
 * - `git push`
 *
 * Generic `git branch`, `git commit`, `git checkout -b`, `git worktree add`,
 * and read-only `gh pr view/list/checks` are NOT blocked in `pr` mode.
 */
export function isPrWorkStartingBashCommand(command: string, depth = 0): boolean {
  return someBashCommand(command, depth, isPrWorkStartingStatement, "mandatory_skills_pr_work_starting_bash");
}

const PR_TASK_COMMAND_PATTERNS: readonly RegExp[] = [
  /\bgh(?:\s+\S+){0,4}?\s+issue\s+(?:create|new)\b/i,
  /\bgh(?:\s+\S+){0,4}?\s+pr\s+(?:create|new|merge|review|edit|close|reopen|ready|comment)\b/i,
  /\bglab(?:\s+\S+){0,4}?\s+issue\s+(?:create|new)\b/i,
  /\bglab(?:\s+\S+){0,4}?\s+mr\s+(?:create|new|merge|approve|note|close|reopen|update)\b/i,
  /\bgit(?:\s+\S+){0,4}?\s+push\b/i,
];

const PR_TASK_NL_PATTERNS: readonly RegExp[] = [
  /\b(?:open|create|submit|file|raise|merge|close|reopen|approve|edit|update)\s+(?:a\s+|an\s+|the\s+)?(?:pull[\s-]?request|merge[\s-]?request|pr|mr|issue)\b/i,
  /\bcomment\s+on\s+(?:a\s+|an\s+|the\s+)?(?:pull[\s-]?request|merge[\s-]?request|pr|mr|issue)\b/i,
  /\bmark\s+(?:a\s+|an\s+|the\s+)?(?:pull[\s-]?request|merge[\s-]?request|pr|mr)\s+ready\b/i,
  /\bpush\s+(?:the\s+|my\s+|this\s+|these\s+)?(?:branch|branches|commits?|changes)\b/i,
  /\bpush\s+to\s+(?:origin|upstream|github|gitlab|remote)\b/i,
];

/** True when a match sits inside quotes or a negated clause ("do not run ..."). */
function isQuotedOrNegatedTaskContext(text: string, index: number): boolean {
  const before = text.slice(0, index);
  let single = false;
  let double = false;
  let backtick = false;
  for (let i = 0; i < before.length; i++) {
    const ch = before[i]!;
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "'" && !double && !backtick) {
      const prev = i > 0 ? before[i - 1]! : "";
      // Apostrophes inside words ("don't", "here's") are not quote delimiters.
      if (!/[A-Za-z0-9]/.test(prev)) single = !single;
      continue;
    }
    if (ch === '"' && !single && !backtick) {
      double = !double;
      continue;
    }
    if (ch === "`" && !single && !double) {
      backtick = !backtick;
      continue;
    }
  }
  if (single || double || backtick) return true;

  const clause = before.split(/[.;!?\n]|\bbut\b|\bhowever\b/i).pop() ?? before;
  return /\b(?:do not|don't|never|avoid|without|instead of|rather than|not|no)\b/i.test(clause);
}

/** True when the matched command is immediately followed by a help/version flag. */
function isHelpOrVersionTaskTail(text: string, endIndex: number): boolean {
  const match = /^\s+(\S+)/.exec(text.slice(endIndex));
  return match ? /^(?:--help|-h|--version|-V)$/i.test(match[1]!) : false;
}

function taskPatternMatches(text: string, pattern: RegExp): boolean {
  const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
  const re = new RegExp(pattern.source, flags);
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (isQuotedOrNegatedTaskContext(text, match.index)) continue;
    if (isHelpOrVersionTaskTail(text, match.index + match[0].length)) continue;
    return true;
  }
  return false;
}

/**
 * Detect PR/issue publishing work in a delegated `subagent` task description.
 *
 * Matches the same command set as `isPrWorkStartingBashCommand` plus explicit
 * natural-language publishing instructions ("open a pull request", "merge the
 * PR", "push the branch", ...). Quoted examples, negated instructions ("do not
 * run git push"), and help/version queries are ignored.
 */
export function isPrWorkStartingTaskText(text: string): boolean {
  if (!text || !text.trim()) return false;
  return [...PR_TASK_COMMAND_PATTERNS, ...PR_TASK_NL_PATTERNS].some((re) => taskPatternMatches(text, re));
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

/** Changes when the file is written or replaced. Empty when there is no file. */
function fileVersion(target: string, cwd: string): string {
  for (const name of [target.trim(), target.trim().replace(/^@/, "")]) {
    try {
      const file = resolveCanonicalTarget(name, cwd);
      const { ino, size, mtimeMs, ctimeMs } = fs.statSync(file);
      return [file, ino, size, mtimeMs, ctimeMs].join(":");
    } catch { /* `@` in front of a path is dropped by the read tool */ }
  }
  return "";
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
  /** `fileVersion` before the read. */
  version: string;
  offset?: number;
  limit?: number;
}

/** Register the opt-in mandatory skill gate on the orchestrator extension API. */
export function registerMandatorySkills(pi: ExtensionAPI): { registerSkillReadTracking: () => void } {
  const noop = { registerSkillReadTracking: (): void => {} };
  if (process.env.PI_SUBAGENT_CHILD === "1") {
    setDelegatedTaskGuard(null);
    log.debug("mandatory_skills_skipped_subagent_child");
    return noop;
  }
  if (process.env.PI_COMS_SUPERVISED_PEER === "1") {
    setDelegatedTaskGuard(null);
    log.debug("mandatory_skills_skipped_supervised_peer");
    return noop;
  }

  const loadedRealPaths = new Set<string>();
  const readIntervalsByRealPath = new Map<string, Array<[number, number]>>();
  const pendingReadCalls = new Map<string, PendingReadCall>();
  /** Sent to the model, but not in its context yet. */
  const queuedRealPaths = new Set<string>();
  let deliveryFailed = false;
  let agentRunning = false;

  /** Send the text of `skills` to the model, in this run or with the next prompt. False when it has to read them itself. */
  const deliverSkills = (skills: MandatorySkillEntry[], deliverAs: "steer" | "nextTurn"): boolean => {
    if (deliveryFailed) return false;
    let texts: string[];
    try {
      const size = skills.reduce((sum, s) => sum + fs.statSync(s.realPath).size, 0);
      if (size > MAX_DELIVERED_SKILL_BYTES) return false;
      texts = skills.map((s) => fs.readFileSync(s.realPath, "utf-8"));
    } catch (err) {
      log.warn("mandatory_skill_delivery_failed", { reason: errMsg(err) });
      return false;
    }
    const fresh = skills.map((skill, i) => ({ skill, text: texts[i] })).filter(({ skill }) => !queuedRealPaths.has(skill.realPath));
    if (fresh.length > 0) {
      // A run can go on without a new prompt, so text for the next prompt does not count as on its way.
      if (deliverAs === "steer") for (const { skill } of fresh) queuedRealPaths.add(skill.realPath);
      void sendSystemNote(
        pi,
        fresh.map(({ skill, text }) => `Full text of the mandatory skill "${skill.name}" (${skill.filePath}). Relative paths in it start at that folder.\n\n${text}`).join("\n\n"),
        { customType: SKILL_MESSAGE_TYPE, deliverAs, display: false, details: { realPaths: fresh.map(({ skill }) => skill.realPath) } },
      ).catch((err) => {
        deliveryFailed = true; // Ask for a read from now on.
        for (const { skill } of fresh) queuedRealPaths.delete(skill.realPath);
        log.warn("mandatory_skill_delivery_failed", { reason: errMsg(err) });
      });
    }
    return true;
  };

  /**
   * Refuse a call and send the skill text along, so the model does not need a turn only to read it.
   * The gate opens when that message reaches the context, not before: other calls of the same turn
   * were made without the skill.
   */
  const blockAndDeliver = (toolName: string, skills: MandatorySkillEntry[], mode: "work" | "pr" = "work") => {
    log.info("mandatory_skill_gate_blocked", { toolName, unread: skills.map((s) => s.name) });
    if (!deliverSkills(skills, "steer")) return { block: true, reason: formatMandatorySkillBlockReason(skills, mode) };
    return { block: true, reason: `⛔ Mandatory skill not loaded yet: ${skills.map((s) => s.name).join(", ")}. The full text follows in the next message. Follow it, then repeat the call if it still fits. Only if no text arrives, read ${skills.map((s) => s.filePath).join(", ")}.` };
  };

  const snapshotState = (): MandatorySkillsReloadSnapshot => ({
    loadedRealPaths: [...loadedRealPaths],
    readIntervals: [...readIntervalsByRealPath.entries()].map(
      ([realPath, intervals]): [string, Array<[number, number]>] => [
        realPath,
        intervals.map(([start, end]): [number, number] => [start, end]),
      ],
    ),
  });
  const syncCurrentReloadState = (): void => {
    reloadStore().current = snapshotState();
  };
  const saveReloadSnapshot = (): void => {
    const store = reloadStore();
    store.pending = store.current ?? snapshotState();
  };
  const restoreReloadSnapshot = (): void => {
    const store = reloadStore();
    const snapshot = store.pending ?? store.current;
    store.pending = null;
    if (!snapshot) return;
    for (const realPath of snapshot.loadedRealPaths) loadedRealPaths.add(realPath);
    for (const [realPath, intervals] of snapshot.readIntervals) {
      readIntervalsByRealPath.set(
        realPath,
        intervals.map(([start, end]): [number, number] => [start, end]),
      );
    }
    store.current = snapshotState();
    log.info("mandatory_skills_reload_state_restored", {
      loaded: snapshot.loadedRealPaths.length,
      intervals: snapshot.readIntervals.length,
    });
  };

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
      const mode = isSkillRequireBeforeWorkMode(realPath, { alreadyResolved: true });
      if (!mode) continue;
      byRealPath.set(realPath, { name: skill.name, filePath: skill.filePath, realPath, mode });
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

  const delegatedTaskGuard = (task: string): string | null => {
    const prUnread = getMandatorySkills().filter(
      (s) => s.mode === "pr" && !loadedRealPaths.has(s.realPath),
    );
    if (prUnread.length === 0) return null;
    return isPrWorkStartingTaskText(task) ? formatMandatorySkillBlockReason(prUnread, "pr") : null;
  };
  setDelegatedTaskGuard(delegatedTaskGuard);

  const resetSessionState = (
    reason: string,
    invalidateCaches: boolean,
    opts?: { preserveLoaded?: boolean },
  ): void => {
    const previouslyLoaded = loadedRealPaths.size;
    if (opts?.preserveLoaded) {
      // Deploy reload: keep read coverage, but drop in-flight read calls and
      // refresh discovery so changed skills are picked up.
      pendingReadCalls.clear();
      queuedRealPaths.clear();
    } else {
      loadedRealPaths.clear();
      readIntervalsByRealPath.clear();
      pendingReadCalls.clear();
      queuedRealPaths.clear();
      clearMandatorySkillsReloadState();
    }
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
    syncCurrentReloadState();
    const logData = { reason, previouslyLoaded, preservedLoaded: opts?.preserveLoaded === true };
    if (previouslyLoaded > 0) {
      log.info("mandatory_skills_session_reset", logData);
    } else {
      log.debug("mandatory_skills_session_reset", logData);
    }
  };

  pi.on("session_start", (event) => {
    const rawReason = typeof (event as any)?.reason === "string" ? (event as any).reason : "";
    const reason = rawReason ? `session_start:${rawReason}` : "session_start";
    const preserveLoaded = rawReason === "reload";
    if (preserveLoaded) restoreReloadSnapshot();
    resetSessionState(reason, true, { preserveLoaded });
  });
  pi.on("session_compact", (event) => {
    // The summary replaced the skill text. Send it again now, instead of refusing the next call for it.
    const lost = isNonMainSession() ? [] : getMandatorySkills().filter((s) => loadedRealPaths.has(s.realPath));
    resetSessionState("session_compact", false);
    // Outside a run it waits for the next prompt: a compaction at the end of the work must not start new work.
    if (lost.length > 0) deliverSkills(lost, agentRunning || event.willRetry ? "steer" : "nextTurn");
  });
  pi.on("session_tree", () => resetSessionState("session_tree", false));
  pi.on("session_shutdown", (event) => {
    const rawReason = typeof (event as any)?.reason === "string" ? (event as any).reason : "";
    const reason = rawReason ? `session_shutdown:${rawReason}` : "session_shutdown";
    const preserveLoaded = rawReason === "reload";
    if (preserveLoaded) saveReloadSnapshot();
    resetSessionState(reason, true, { preserveLoaded });
  });
  pi.on("turn_start", () => {
    mandatoryCacheDirty = true;
  });
  pi.on("message_start", (event: any) => {
    const message = event?.message;
    if (message?.customType !== SKILL_MESSAGE_TYPE || !Array.isArray(message.details?.realPaths)) return;
    for (const realPath of message.details.realPaths) {
      loadedRealPaths.add(realPath);
      queuedRealPaths.delete(realPath);
    }
    syncCurrentReloadState();
    log.info("mandatory_skill_delivered", { count: message.details.realPaths.length });
  });
  pi.on("agent_start", () => {
    agentRunning = true;
  });
  pi.on("agent_end", () => {
    agentRunning = false;
    queuedRealPaths.clear(); // An abort drops what was still queued.
  });

  pi.on("tool_call", (rawEvent, ctx) => {
    if (isNonMainSession()) return;
    const event = asBashCall(rawEvent);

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
            version: fileVersion(target, cwd),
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

    const workUnread = unread.filter((s) => (s.mode ?? "work") === "work");
    const prUnread = unread.filter((s) => s.mode === "pr");

    if (toolName === "bash") {
      const args = (
        typeof (event as any)?.input === "object" && (event as any)?.input !== null ? (event as any).input : {}
      ) as Record<string, unknown>;
      const command = typeof args.command === "string" ? args.command : "";
      const blocked: MandatorySkillEntry[] = [];
      if (workUnread.length > 0 && isWorkStartingBashCommand(command)) blocked.push(...workUnread);
      if (prUnread.length > 0 && isPrWorkStartingBashCommand(command)) blocked.push(...prUnread);
      if (blocked.length === 0) return undefined;
      const mode = blocked.some((s) => (s.mode ?? "work") === "work") ? "work" : "pr";
      return blockAndDeliver(toolName, blocked, mode);
    }

    // `pr`-mode skills never block generic tools, but they do block delegating
    // PR/issue publishing work to a subagent (which would bypass the bash gate).
    if (toolName === "subagent" && workUnread.length === 0 && prUnread.length > 0) {
      const input = (
        typeof (event as any)?.input === "object" && (event as any)?.input !== null ? (event as any).input : {}
      ) as Record<string, unknown>;
      const taskTexts: string[] = [];
      if (typeof input.task === "string") taskTexts.push(input.task);
      for (const key of ["tasks", "chain"] as const) {
        const list = input[key];
        if (!Array.isArray(list)) continue;
        for (const item of list) {
          if (typeof item === "string") taskTexts.push(item);
          else if (item && typeof item === "object" && typeof (item as any).task === "string") {
            taskTexts.push((item as any).task);
          }
        }
      }
      if (taskTexts.some((text) => isPrWorkStartingTaskText(text))) {
        return blockAndDeliver(toolName, prUnread, "pr");
      }
    }

    // Only `work`-mode skills block generic work-starting tools.
    if (workUnread.length === 0) return undefined;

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

    return blockAndDeliver(toolName, workUnread);
  });

  // Deferred: index.ts calls this AFTER registerEnforcement, so a result that enforcement
  // turned into an error is never recorded as a successful read that unlocks the gate.
  const registerSkillReadTracking = (): void => {
    pi.on("tool_result", (event, ctx) => {
        if (isNonMainSession()) return;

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

        // Replaced during the read: the text can be from the old file, so it says nothing about the new one.
        if (pending && pending.version !== fileVersion(target, cwd)) {
          log.info("mandatory_skill_changed_during_read", { skill: matched.name, realPath: matched.realPath });
          return;
        }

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
        syncCurrentReloadState();

        if (intervalsCoverRange(merged, range.bodyStartLine, requiredEnd)) {
          loadedRealPaths.add(matched.realPath);
          syncCurrentReloadState();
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
  };
  return { registerSkillReadTracking };
}
