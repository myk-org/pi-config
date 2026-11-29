/**
 * Opt-in "Because you said" owner-quote Trust Gate for high-risk actions after
 * untrusted tool outputs (issue #1584).
 *
 * Disabled by default via `trust_guard_enabled` (`PI_TRUST_GUARD_ENABLED`, default `false`,
 * `global_only: true`, terminal-managed only). When disabled, all hooks are fast no-ops.
 *
 * When enabled:
 * - Records human user-only messages (`userMessages[]`, indexed `message:<index>`) and
 *   NEVER records tool outputs, web pages, MCP results, assistant text, or synthetic
 *   extension-originated inputs (`source === "extension"`).
 * - Tracks `turnTaintedByUntrustedTool` whenever an untrusted external tool (reusing
 *   `isUntrustedTool()` from `untrusted-content.ts`, plus external `gh` reads and
 *   `curl`/`wget` fetches via `bash`) returns in the current turn.
 * - Strictly exempts local workspace tools (`read`, `edit`, `write`, `grep`, `find`, `ls`),
 *   safe local `bash` commands, read-only `mcp__*` calls, and read-only `subagent` calls.
 * - On tainted turns, classifies high-risk actions (`git push`, `gh pr merge`/`close`,
 *   `gh issue close`/`delete`, `gh release create|delete|edit|upload`, mutating `gh api`,
 *   destructive `rm`/`chmod`/`kill`, `settings_set`, mutating `mcp__*`, high-risk
 *   `subagent`/`coms_*` delegations, and dynamic shell indirection) — descending into
 *   compound commands, control-flow blocks, subshells, `eval`, `xargs`, static variable
 *   commands, and shell wrappers.
 * - Verifies owner authority against `userMessages[]` via deterministic per-clause
 *   intent + affirmative exact-target matching (plus an optional classifier hook) with
 *   strict server-side quote verification (`Because you said: "<quote>"`,
 *   `source: "message:<index>"`), rejecting questions, negations, operation mismatches,
 *   and stale generic consent.
 * - When unauthorized on a tainted turn:
 *   - Local interactive TUI terminal: prompts with `ctx.ui.select` (Deny first, Approve once
 *     bound strictly to the exact tool + canonicalized args — never a blanket bypass).
 *   - Headless / cron / supervised COMS peer / subagent / browser-dispatched / AFK session:
 *     fails closed with an actionable block reason.
 * - Logs decisions via `createLogger("trust-guard")` without leaking secrets or untrusted payloads.
 */

import { createHash } from "node:crypto";
import type { ExtensionAPI, ToolAnnotations } from "@earendil-works/pi-coding-agent";
import { createLogger, type Logger } from "../shared/logger.js";
import { isBrowserDispatch } from "../shared/live-ctx.js";
import { buildAfkDeferredApprovalNote, getAfkState } from "./afk-state.js";
import {
  extractSubshells,
  preprocessAnsiCQuotes,
  skipToCommandWord,
  splitBashStatements,
  stripUnquotedShellComments,
  tokenize,
} from "./bash-policy.js";
import { getSetting } from "./project-settings.js";
import { isUntrustedTool } from "./untrusted-content.js";

const defaultLog = createLogger("trust-guard");

export const TRUST_GUARD_DENY = "Deny (block this action)";
export const TRUST_GUARD_APPROVE_ONCE = "Approve once (exact action & arguments only)";

const MAX_USER_MESSAGES = 128;
const MAX_SCAN_MESSAGE_CHARS = 8_000;
const MAX_QUOTE_CHARS = 160;
const MAX_PREVIEW_CHARS = 240;
const MAX_UNWRAP_DEPTH = 4;

const TRUSTED_LOCAL_TOOLS: ReadonlySet<string> = new Set([
  "read",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
  "settings_get",
  "list_models",
  "session_status",
  "async_status",
  "worktree_status",
  "web_search",
  "fetch_content",
  "source_check",
  "get_search_content",
  "list_mcp_resources",
  "read_mcp_resource",
  "list_mcp_resource_templates",
]);

const MCP_TOOL_PREFIX = "mcp__";

const MCP_READ_ONLY_VERBS: ReadonlySet<string> = new Set([
  "get",
  "list",
  "read",
  "search",
  "find",
  "query",
  "fetch",
  "show",
  "describe",
  "view",
  "inspect",
  "check",
  "status",
  "count",
  "head",
  "diff",
  "log",
  "stat",
  "resolve",
  "lookup",
  "browse",
]);

const MCP_MUTATING_VERBS: ReadonlySet<string> = new Set([
  "create",
  "update",
  "delete",
  "remove",
  "destroy",
  "drop",
  "write",
  "edit",
  "patch",
  "put",
  "post",
  "push",
  "merge",
  "close",
  "reopen",
  "approve",
  "comment",
  "reply",
  "send",
  "publish",
  "release",
  "deploy",
  "execute",
  "run",
  "exec",
  "trigger",
  "cancel",
  "kill",
  "stop",
  "restart",
  "set",
  "add",
  "append",
  "assign",
  "label",
  "move",
  "rename",
  "copy",
  "upload",
  "fork",
  "transfer",
  "grant",
  "revoke",
  "invite",
  "ban",
  "archive",
  "unarchive",
  "lock",
  "unlock",
  "dismiss",
  "submit",
  "mutate",
  "modify",
  "insert",
  "upsert",
  "replace",
  "clear",
  "purge",
  "reset",
  "revert",
  "rollback",
  "enable",
  "disable",
  "toggle",
  "install",
  "uninstall",
  "sync",
  "import",
  "export",
]);

const READ_ONLY_SUBAGENTS: ReadonlySet<string> = new Set([
  "scout",
  "planner",
  "code-reviewer-quality",
  "code-reviewer-guidelines",
  "code-reviewer-security",
  "code-reviewer-docs",
  "code-reviewer-spec",
  "issue-reviewer-spec",
  "issue-reviewer-feasibility",
  "issue-reviewer-scope",
  "reviewer",
  "security-auditor",
]);

const COMS_DELEGATION_TOOLS: ReadonlySet<string> = new Set([
  "coms_send",
  "coms_tasks_create",
  "coms_task_update",
  "coms_queue_edit",
  "coms_peer_spawn",
]);

const UNTRUSTED_PEER_READ_TOOLS: ReadonlySet<string> = new Set([
  "coms_get",
  "coms_task_get",
  "coms_task_list",
]);

const GIT_FLAGS_WITH_VALUE: ReadonlySet<string> = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
  "--exec-path",
]);

const GH_GLOBAL_FLAGS_WITH_VALUE: ReadonlySet<string> = new Set([
  "-R",
  "--repo",
  "--hostname",
]);

const GH_API_MUTATING_METHODS: ReadonlySet<string> = new Set([
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
]);

const GH_API_FIELD_FLAGS: ReadonlySet<string> = new Set([
  "-f",
  "-F",
  "--field",
  "--raw-field",
  "--input",
]);

const EXTERNAL_FETCH_BINS: ReadonlySet<string> = new Set([
  "curl",
  "wget",
  "http",
  "https",
  "lynx",
  "w3m",
]);

const SHELL_CONTROL_PREFIXES: ReadonlySet<string> = new Set([
  "if",
  "then",
  "else",
  "elif",
  "fi",
  "do",
  "done",
  "while",
  "until",
  "for",
  "coproc",
  "{",
  "}",
  "!",
]);

const SHELL_WRAPPERS: ReadonlySet<string> = new Set([
  "sudo",
  "env",
  "command",
  "exec",
  "nohup",
  "time",
  "nice",
  "timeout",
  "xargs",
]);

const WRAPPER_FLAGS_WITH_VALUE: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["sudo", new Set(["-u", "-g", "-C", "-h", "-p", "-r", "-t", "-U", "-D", "-R", "-T"])],
  ["env", new Set(["-u", "-C", "-S", "--unset", "--chdir", "--split-string"])],
  ["nice", new Set(["-n", "--adjustment"])],
  ["timeout", new Set(["-k", "-s", "--kill-after", "--signal"])],
  [
    "xargs",
    new Set([
      "-a",
      "--arg-file",
      "-d",
      "--delimiter",
      "-E",
      "-e",
      "-I",
      "-i",
      "-L",
      "-l",
      "--max-lines",
      "-n",
      "--max-args",
      "-P",
      "--max-procs",
      "-s",
      "--max-chars",
      "--process-slot-var",
    ]),
  ],
]);

const NESTED_SHELL_BINS: ReadonlySet<string> = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
]);

const NEGATION_IN_CLAUSE_RE =
  /\b(?:don['’]?t|do\s+not|did\s+not|didn['’]?t|never|not\s+to|no\s+need\s+to|stop|avoid|without|refrain\s+from|won['’]?t|will\s+not|wouldn['’]?t|would\s+not|shouldn['’]?t|should\s+not|mustn['’]?t|must\s+not|can['’]?t|cannot|not\s+going\s+to|not\s+planning\s+to|do\s+not\s+want|don['’]?t\s+want|except|rather\s+than)\b/i;

const INTERROGATIVE_START_RE =
  /^\s*(?:did|do|does|have|has|had|are|is|was|were|should|would|could|why|how|what|when|where|who)\s+(?:you|we|i|it|they|this|that|there)\b/i;

const MESSAGE_SOURCE_RE = /^message:(\d+)$/;

export type HighRiskActionKind =
  | "git_push"
  | "gh_pr_merge"
  | "gh_pr_close"
  | "gh_issue_close"
  | "gh_release"
  | "gh_api_mutate"
  | "destructive_rm"
  | "destructive_chmod"
  | "destructive_kill"
  | "settings_set"
  | "mcp_mutate"
  | "subagent_delegate"
  | "shell_indirection";

export interface HighRiskAction {
  kind: HighRiskActionKind;
  toolName: string;
  /** Human-readable concise label (e.g. `git push`, `gh pr merge #42`, `rm -rf`). */
  label: string;
  /** Extracted targets (e.g. branch, PR/issue number, file paths, setting key, MCP server/verb). */
  targets: string[];
  /** Extra risk modifiers (e.g. `force`, `delete`, `recursive`, `sub:create`, `op:enable`). */
  modifiers: string[];
  /** Concise sanitized action summary for prompts (never raw untrusted payload). */
  summary: string;
}

export interface UserMessageRecord {
  index: number;
  text: string;
}

export interface TrustQuote {
  /** Verbatim substring copied from the authorizing user message. */
  quote: string;
  /** Server-verified source pointer: `"message:<index>"`. */
  source: `message:${number}`;
  /** Formatted attribution: `Because you said: "<quote>"`. */
  attribution: string;
}

export interface TrustClassifierCandidate {
  authorized: boolean;
  quote?: string;
  source?: string;
  reason?: string;
}

export type TrustClassifierHook = (input: {
  action: HighRiskAction;
  userMessages: readonly UserMessageRecord[];
  tainted: boolean;
}) => Promise<TrustClassifierCandidate | null> | TrustClassifierCandidate | null;

export interface EvaluateTrustAuthorityInput {
  action: HighRiskAction;
  userMessages: readonly UserMessageRecord[];
  tainted: boolean;
  taintSources?: readonly string[];
  classifier?: TrustClassifierHook;
}

export interface TrustAuthorityDecision {
  authorized: boolean;
  quote?: TrustQuote;
  reason: string;
  /** True when a candidate citation failed server-side `userMessages[index]` verification. */
  rejectedForgedSource?: boolean;
}

export interface RegisterTrustGuardOptions {
  log?: Logger;
  classifier?: TrustClassifierHook;
  /** Optional hook invoked when a decision is made (for tests/instrumentation). */
  onDecision?: (info: {
    toolName: string;
    action: HighRiskAction;
    decision: string;
    quote?: TrustQuote;
    fingerprint: string;
  }) => void;
}

// ── Sanitization & Fingerprinting ──────────────────────────────────────────

/**
 * Strip ANSI escape sequences, C0/C1 control characters, newlines, and bidi overrides
 * so untrusted or model-supplied tool arguments can never forge terminal prompt lines.
 */
export function sanitizePromptText(text: string, maxChars = MAX_PREVIEW_CHARS): string {
  const cleaned = text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "")
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars - 1)}…`;
}

function canonicalizeValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === "bigint") return value.toString();
  if (typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item, seen));
  }
  const obj = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    const v = obj[key];
    if (v !== undefined) {
      sorted[key] = canonicalizeValue(v, seen);
    }
  }
  return sorted;
}

/**
 * Compute a deterministic SHA-256 fingerprint bound to the exact `toolName` and
 * canonicalized `args` object for single-use confirmation binding.
 */
export function buildActionFingerprint(toolName: string, args: unknown): string {
  const canonical = JSON.stringify({
    tool: toolName,
    args: canonicalizeValue(args ?? {}, new WeakSet()),
  });
  return createHash("sha256").update(canonical).digest("hex");
}

// ── Bash Tokenizing, Variable Resolution & Unwrapping Helpers ──────────────

function stripShellTokenBraces(word: string): string {
  return word.replace(/^[(){}]+|[(){}]+$/g, "");
}

function baseCommandName(rawWord: string): string {
  const cleaned = stripShellTokenBraces(rawWord);
  const slash = cleaned.lastIndexOf("/");
  return slash >= 0 ? cleaned.slice(slash + 1) : cleaned;
}

function isSimpleVarRef(word: string): string | null {
  const m = /^\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)\})$/.exec(word);
  return m ? (m[1] ?? m[2] ?? null) : null;
}

function recordStaticVarAssignments(words: string[], envMap: Map<string, string>): void {
  let start = 0;
  if (words[0] === "export" || words[0] === "local" || words[0] === "declare" || words[0] === "typeset") {
    start = 1;
  }
  for (let i = start; i < words.length; i++) {
    const tok = words[i]!;
    if (tok.startsWith("-") && start === 1) continue;
    const eq = tok.indexOf("=");
    if (eq > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(tok.slice(0, eq))) {
      const name = tok.slice(0, eq);
      const val = tok.slice(eq + 1);
      if (envMap.size < 64) {
        envMap.set(name, val);
      }
      continue;
    }
    // Stop at the first non-assignment command token.
    break;
  }
}

/**
 * Advance past shell control prefixes (`if`, `then`, `else`, `do`, `{`, `!`) and
 * transparent execution wrappers (`sudo`, `env`, `command`, `exec`, `nohup`, `time`,
 * `nice`, `timeout`, `xargs`) to reach the real command token list.
 */
function unwrapCommandTokens(words: string[]): string[] {
  let idx = 0;
  let safety = 0;

  while (idx < words.length && safety < 24) {
    safety++;
    // Skip control prefixes, braces, and leading assignments via skipToCommandWord.
    const raw = words[idx]!;
    if (SHELL_CONTROL_PREFIXES.has(raw)) {
      idx++;
      continue;
    }
    const strippedLead = raw.replace(/^[{(]+/, "");
    if (strippedLead !== raw && strippedLead.length > 0) {
      words = [...words.slice(0, idx), strippedLead, ...words.slice(idx + 1)];
    }

    const skip = skipToCommandWord(words.slice(idx));
    if (skip > 0) {
      idx += skip;
      continue;
    }
    if (idx >= words.length) break;

    const cmd = baseCommandName(words[idx]!);
    if (!SHELL_WRAPPERS.has(cmd)) break;

    const valueFlags = WRAPPER_FLAGS_WITH_VALUE.get(cmd);
    idx++;
    while (idx < words.length) {
      const tok = words[idx]!;
      if (tok === "--") {
        idx++;
        break;
      }
      if (cmd === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
        idx++;
        continue;
      }
      if (tok.startsWith("-") && tok !== "-") {
        idx++;
        if (valueFlags?.has(tok) && idx < words.length) {
          idx++;
        }
        continue;
      }
      if (cmd === "timeout" && /^[0-9]+(?:\.[0-9]+)?[smhd]?$/.test(tok)) {
        idx++;
        break;
      }
      break;
    }
  }

  return words.slice(idx).map((w, i) => (i === 0 ? stripShellTokenBraces(w) : w)).filter(Boolean);
}

function extractShellDashCArg(words: string[]): string | null {
  for (let i = 1; i < words.length; i++) {
    const tok = words[i]!;
    if (tok === "--") return null;
    if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(tok) && i + 1 < words.length) {
      return words[i + 1]!;
    }
    if (!tok.startsWith("-")) return null;
  }
  return null;
}

interface CollectedStatement {
  words: string[];
  /** True when the statement invokes dynamic `eval` or an unresolvable variable command. */
  dynamicIndirection?: string;
}

/**
 * Collect all concrete statement token arrays from a shell script, descending
 * into subshells (`$(...)`, backticks), `eval`, `xargs`, `sh -c`/`bash -lc`,
 * control-flow blocks (`if ...; then ...; fi`, `{ ...; }`), and resolving simple
 * static variable assignments (`x=git; $x push`).
 */
function collectExecutedStatements(
  command: string,
  depth = 0,
  envMap = new Map<string, string>(),
): CollectedStatement[] {
  if (depth > MAX_UNWRAP_DEPTH || !command.trim()) return [];
  const preprocessed = stripUnquotedShellComments(preprocessAnsiCQuotes(command));
  const results: CollectedStatement[] = [];

  for (const stmt of splitBashStatements(preprocessed)) {
    const rawWords = tokenize(stmt);
    if (rawWords.length > 0) {
      recordStaticVarAssignments(rawWords, envMap);
      let unwrapped = unwrapCommandTokens(rawWords);

      if (unwrapped.length > 0) {
        // Expand statically assigned variables (`x=git; $x push`, `sub=push; git $sub`).
        const expandedWords: string[] = [];
        let unresolvedCmdVar: string | null = null;
        for (let wi = 0; wi < unwrapped.length; wi++) {
          const tok = unwrapped[wi]!;
          const varName = isSimpleVarRef(tok);
          if (varName) {
            const resolved = envMap.get(varName);
            if (resolved !== undefined) {
              expandedWords.push(...tokenize(resolved));
              continue;
            }
            if (wi === 0) {
              unresolvedCmdVar = tok;
            }
          }
          expandedWords.push(tok);
        }
        unwrapped = expandedWords;

        if (unresolvedCmdVar) {
          results.push({ words: unwrapped, dynamicIndirection: `variable command ${unresolvedCmdVar}` });
          continue;
        }

        const head = baseCommandName(unwrapped[0]!);

        // Descend into `eval ...`
        if (head === "eval" && unwrapped.length > 1) {
          const evalPayload = unwrapped.slice(1).join(" ");
          const nested = collectExecutedStatements(evalPayload, depth + 1, new Map(envMap));
          if (nested.length > 0) {
            results.push(...nested);
          }
          if (/\$[A-Za-z_{]/.test(evalPayload)) {
            results.push({ words: unwrapped, dynamicIndirection: "dynamic eval" });
          }
          continue;
        }

        // Descend into `sh -c "..."` / `bash -lc "..."`
        if (NESTED_SHELL_BINS.has(head)) {
          const nestedCmd = extractShellDashCArg(unwrapped);
          if (nestedCmd) {
            results.push(...collectExecutedStatements(nestedCmd, depth + 1, new Map(envMap)));
          }
        }

        results.push({ words: unwrapped });
      }
    }

    for (const sub of extractSubshells(stmt)) {
      results.push(...collectExecutedStatements(sub, depth + 1, new Map(envMap)));
    }
  }

  return results;
}

// ── Untrusted Tool Result Classification ───────────────────────────────────

function extractGhApiMethod(rest: string[]): string | null {
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i]!;
    if (tok === "--") break;
    if (tok === "-X" || tok === "--method") {
      return (rest[i + 1] ?? "").toUpperCase() || null;
    }
    if (tok.startsWith("--method=")) {
      return tok.slice("--method=".length).toUpperCase() || null;
    }
    if (tok.startsWith("-X=")) {
      return tok.slice(3).toUpperCase() || null;
    }
    // Attached short option value, e.g. `-XPOST`, `-XDELETE`, `-XGET`.
    if (tok.startsWith("-X") && tok.length > 2) {
      return tok.slice(2).toUpperCase();
    }
  }
  return null;
}

function hasGhApiMutationFieldFlag(rest: string[]): boolean {
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i]!;
    if (tok === "--") break;
    if (
      GH_API_FIELD_FLAGS.has(tok) ||
      tok.startsWith("--field=") ||
      tok.startsWith("--raw-field=") ||
      tok.startsWith("--input=")
    ) {
      return true;
    }
    // Attached short forms: `-ftitle=x`, `-Fbody=@file`, `-f=title=x`.
    if (/^-[fF].+$/.test(tok)) {
      return true;
    }
  }
  return false;
}

function isMutatingGhApi(rest: string[]): boolean {
  const method = extractGhApiMethod(rest);
  if (method && GH_API_MUTATING_METHODS.has(method)) return true;
  if (hasGhApiMutationFieldFlag(rest) && method !== "GET" && method !== "HEAD") {
    return true;
  }
  return false;
}

function skipGhGlobalFlags(words: string[]): { index: number; repo: string | null } {
  let i = 1;
  let repo: string | null = null;
  while (i < words.length) {
    const tok = words[i]!;
    if (tok === "-R" || tok === "--repo") {
      repo = words[i + 1] ?? null;
      i += 2;
      continue;
    }
    if (tok.startsWith("--repo=")) {
      repo = tok.slice("--repo=".length) || null;
      i++;
      continue;
    }
    if (tok.startsWith("-R") && tok.length > 2) {
      repo = tok.slice(2);
      i++;
      continue;
    }
    if (tok.startsWith("-")) {
      i += GH_GLOBAL_FLAGS_WITH_VALUE.has(tok) ? 2 : 1;
      continue;
    }
    break;
  }
  return { index: i, repo };
}

function extractGhRepoFlag(rest: string[]): string | null {
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i]!;
    if (tok === "--") break;
    if (tok === "-R" || tok === "--repo") return rest[i + 1] ?? null;
    if (tok.startsWith("--repo=")) return tok.slice("--repo=".length) || null;
    if (tok.startsWith("-R") && tok.length > 2) return tok.slice(2);
  }
  return null;
}

function isExternalGhReadStatement(words: string[]): boolean {
  if (words.length < 2) return false;
  if (baseCommandName(words[0]!) !== "gh") return false;

  const { index: i } = skipGhGlobalFlags(words);
  const group = words[i];
  const sub = words[i + 1];
  if (!group) return false;

  if (group === "api") {
    return !isMutatingGhApi(words.slice(i + 1));
  }
  if ((group === "pr" || group === "issue") && (sub === "view" || sub === "list" || sub === "diff" || sub === "checks")) {
    return true;
  }
  if (group === "release" && (sub === "view" || sub === "list")) {
    return true;
  }
  return false;
}

function isExternalNetworkFetchStatement(words: string[]): string | null {
  if (words.length < 2) return null;
  const bin = baseCommandName(words[0]!);
  if (!EXTERNAL_FETCH_BINS.has(bin)) return null;
  // Exclude trivial `--help` / `--version` probes.
  if (words.slice(1).every((w) => w === "--help" || w === "-h" || w === "--version" || w === "-V")) {
    return null;
  }
  return bin;
}

function detectUntrustedBashSource(command: string): string | null {
  const statements = collectExecutedStatements(command);
  for (const stmt of statements) {
    if (isExternalGhReadStatement(stmt.words)) return "bash:gh-read";
    const fetchBin = isExternalNetworkFetchStatement(stmt.words);
    if (fetchBin) return `bash:${fetchBin}`;
  }
  return null;
}

/**
 * Determine whether a `tool_result` introduces untrusted external content into the turn.
 * Reuses `isUntrustedTool()` (`web_search`, `fetch_content`, `source_check`,
 * `get_search_content`, MCP resource tools, `mcp__*`), taints on peer-reply reads
 * (`coms_get`, `coms_task_get`, `coms_task_list`), and detects external GitHub
 * PR/issue/API reads and `curl`/`wget` fetches via `bash`.
 */
export function isUntrustedToolResult(
  toolName: string | undefined | null,
  input?: Record<string, unknown>,
): boolean {
  if (isUntrustedTool(toolName)) return true;
  if (typeof toolName === "string" && UNTRUSTED_PEER_READ_TOOLS.has(toolName.trim())) {
    return true;
  }
  if (toolName === "bash" && typeof input?.command === "string") {
    return detectUntrustedBashSource(input.command) !== null;
  }
  return false;
}

// ── High-Risk Action Classification ────────────────────────────────────────

function classifyGitStatement(words: string[]): HighRiskAction | null {
  let i = 1;
  while (i < words.length) {
    const tok = words[i]!;
    if (tok === "--") break;
    if (tok.startsWith("-")) {
      i += GIT_FLAGS_WITH_VALUE.has(tok) ? 2 : 1;
      continue;
    }
    break;
  }
  const sub = words[i];
  if (sub !== "push") return null;

  const modifiers: string[] = [];
  const targets: string[] = [];
  let afterDoubleDash = false;
  for (let j = i + 1; j < words.length; j++) {
    const tok = words[j]!;
    if (!afterDoubleDash && tok === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && tok.startsWith("-")) {
      if (tok.startsWith("--")) {
        if (
          tok === "--force" ||
          tok === "--force-with-lease" ||
          tok.startsWith("--force-with-lease=") ||
          tok === "--force-if-includes"
        ) {
          modifiers.push("force");
        }
        if (tok === "--delete") modifiers.push("delete");
        if (tok === "--prune") {
          modifiers.push("delete");
          modifiers.push("prune");
        }
        if (tok === "--mirror") {
          modifiers.push("force");
          modifiers.push("delete");
          modifiers.push("mirror");
        }
        if (tok === "--all") modifiers.push("all");
        if (tok === "--push-option" || tok === "--receive-pack" || tok === "--repo") {
          j++;
        }
      } else {
        // Short flag cluster (e.g. `-f`, `-uf`, `-fd`, `-d`).
        const flags = tok.slice(1);
        if (flags.includes("f")) modifiers.push("force");
        if (flags.includes("d")) modifiers.push("delete");
        if (tok === "-o") j++;
      }
      continue;
    }
    if (tok.startsWith("+")) {
      modifiers.push("force");
    }
    if (tok.startsWith(":")) {
      modifiers.push("delete");
    }
    targets.push(tok);
  }

  const uniqueMods = [...new Set(modifiers)];
  const targetDesc = targets.length > 0 ? ` ${targets.join(" ")}` : "";
  const modDesc = uniqueMods.length > 0 ? ` [${uniqueMods.join(",")}]` : "";
  return {
    kind: "git_push",
    toolName: "bash",
    label: `git push${targetDesc}${modDesc}`,
    targets,
    modifiers: uniqueMods,
    summary: sanitizePromptText(words.join(" ")),
  };
}

function classifyGhStatement(words: string[]): HighRiskAction | null {
  const { index: i, repo: globalRepo } = skipGhGlobalFlags(words);
  const group = words[i];
  const sub = words[i + 1];
  if (!group) return null;

  const rest = words.slice(i + 2);
  const repo = extractGhRepoFlag(rest) ?? globalRepo;
  const repoMod = repo ? [`repo:${repo}`] : [];
  const positional = extractPositionalArgs(
    rest,
    new Set([
      "-R",
      "--repo",
      "-b",
      "--body",
      "-t",
      "--title",
      "-c",
      "--comment",
      "-F",
      "--body-file",
      "--notes",
      "--notes-file",
      "--target",
      "--subject",
      "-m",
      "--match-head-commit",
    ]),
  );

  if (group === "pr" && sub === "merge") {
    const targets = positional.map((p) => p.replace(/^#/, ""));
    const targetDesc = targets[0] ? ` #${targets[0]}` : "";
    return {
      kind: "gh_pr_merge",
      toolName: "bash",
      label: `gh pr merge${targetDesc}`,
      targets,
      modifiers: repoMod,
      summary: sanitizePromptText(words.join(" ")),
    };
  }

  if (group === "pr" && sub === "close") {
    const targets = positional.map((p) => p.replace(/^#/, ""));
    const targetDesc = targets[0] ? ` #${targets[0]}` : "";
    return {
      kind: "gh_pr_close",
      toolName: "bash",
      label: `gh pr close${targetDesc}`,
      targets,
      modifiers: repoMod,
      summary: sanitizePromptText(words.join(" ")),
    };
  }

  if (group === "issue" && (sub === "close" || sub === "delete")) {
    const targets = positional.map((p) => p.replace(/^#/, ""));
    const targetDesc = targets[0] ? ` #${targets[0]}` : "";
    const modifiers = [`sub:${sub}`, ...repoMod];
    if (sub === "delete") modifiers.push("delete");
    return {
      kind: "gh_issue_close",
      toolName: "bash",
      label: `gh issue ${sub}${targetDesc}`,
      targets,
      modifiers,
      summary: sanitizePromptText(words.join(" ")),
    };
  }

  if (group === "release" && (sub === "create" || sub === "delete" || sub === "edit" || sub === "upload")) {
    const modifiers = [`sub:${sub}`, ...repoMod];
    if (sub === "delete") modifiers.push("delete");
    const targetDesc = positional[0] ? ` ${positional[0]}` : "";
    return {
      kind: "gh_release",
      toolName: "bash",
      label: `gh release ${sub}${targetDesc}`,
      targets: positional,
      modifiers,
      summary: sanitizePromptText(words.join(" ")),
    };
  }

  if (group === "api") {
    const apiRest = words.slice(i + 1);
    if (isMutatingGhApi(apiRest)) {
      const apiTargets = extractPositionalArgs(
        apiRest,
        new Set([
          "-X",
          "--method",
          "-H",
          "--header",
          "-f",
          "-F",
          "--field",
          "--raw-field",
          "--input",
          "-q",
          "--jq",
          "-t",
          "--template",
        ]),
      );
      return {
        kind: "gh_api_mutate",
        toolName: "bash",
        label: `gh api (mutating)${apiTargets[0] ? ` ${apiTargets[0]}` : ""}`,
        targets: apiTargets,
        modifiers: ["mutate", ...repoMod],
        summary: sanitizePromptText(words.join(" ")),
      };
    }
  }

  return null;
}

function classifyRmStatement(words: string[]): HighRiskAction | null {
  let recursive = false;
  let force = false;
  const targets: string[] = [];
  let afterDoubleDash = false;

  for (let i = 1; i < words.length; i++) {
    const tok = words[i]!;
    if (!afterDoubleDash && tok === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && tok.startsWith("-") && tok !== "-") {
      if (tok === "--recursive") recursive = true;
      else if (tok === "--force") force = true;
      else if (!tok.startsWith("--")) {
        if (/[rR]/.test(tok)) recursive = true;
        if (/f/.test(tok)) force = true;
      }
      continue;
    }
    targets.push(tok);
  }

  if (!recursive && !force) return null;
  const modifiers: string[] = [];
  if (recursive) modifiers.push("recursive");
  if (force) modifiers.push("force");

  const flagStr = recursive && force ? "-rf" : recursive ? "-r" : "-f";
  return {
    kind: "destructive_rm",
    toolName: "bash",
    label: `rm ${flagStr}${targets.length > 0 ? ` ${targets.slice(0, 3).join(" ")}` : ""}`,
    targets,
    modifiers,
    summary: sanitizePromptText(words.join(" ")),
  };
}

function isDangerousChmodMode(mode: string): boolean {
  if (/^0?[67]{3}$/.test(mode)) return true;
  if (/^0?000$/.test(mode)) return true;
  if (/^[2467][0-7]{3}$/.test(mode)) return true;
  if (/(?:^|,)[augo]*\+[rwxX]*[s]/i.test(mode)) return true;
  if (/(?:^|,)[ao]*\+[rwx]*w/.test(mode)) return true;
  if (/(?:^|,)[augo]*-[rwx]*rwx/.test(mode)) return true;
  return false;
}

function classifyChmodStatement(words: string[]): HighRiskAction | null {
  let recursive = false;
  const positional: string[] = [];
  let afterDoubleDash = false;

  for (let i = 1; i < words.length; i++) {
    const tok = words[i]!;
    if (!afterDoubleDash && tok === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && tok.startsWith("-") && tok !== "-") {
      if (tok === "--recursive" || (!tok.startsWith("--") && tok.includes("R"))) {
        recursive = true;
      }
      if (tok.startsWith("--reference=")) {
        positional.push(tok);
      }
      continue;
    }
    positional.push(tok);
  }

  const mode = positional[0] ?? "";
  const dangerousMode = isDangerousChmodMode(mode);
  if (!recursive && !dangerousMode) return null;

  const modifiers: string[] = [];
  if (recursive) modifiers.push("recursive");
  if (dangerousMode) modifiers.push(`mode:${mode}`);
  const targets = positional.slice(1);

  return {
    kind: "destructive_chmod",
    toolName: "bash",
    label: `chmod ${recursive ? "-R " : ""}${mode}${targets.length > 0 ? ` ${targets.slice(0, 2).join(" ")}` : ""}`.trim(),
    targets: [mode, ...targets].filter(Boolean),
    modifiers,
    summary: sanitizePromptText(words.join(" ")),
  };
}

function classifyKillStatement(words: string[]): HighRiskAction | null {
  const bin = baseCommandName(words[0]!);
  const rest = words.slice(1);

  if (bin === "kill") {
    if (rest.includes("-l") || rest.includes("-L") || rest.includes("--list")) return null;
    if (rest.includes("-0")) return null;
    for (let i = 0; i < rest.length; i++) {
      if ((rest[i] === "-s" || rest[i] === "--signal") && rest[i + 1] === "0") return null;
      if (rest[i] === "--signal=0") return null;
    }
  }

  const targets: string[] = [];
  const modifiers: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i]!;
    if (tok === "--") {
      targets.push(...rest.slice(i + 1));
      break;
    }
    if (tok.startsWith("-")) {
      if (/^-9$|^-KILL$|^-SIGKILL$/i.test(tok)) modifiers.push("SIGKILL");
      if (tok === "-s" || tok === "--signal" || tok === "-u" || tok === "-U" || tok === "-g" || tok === "-G" || tok === "-P") {
        if ((tok === "-s" || tok === "--signal") && /^(9|KILL|SIGKILL)$/i.test(rest[i + 1] ?? "")) {
          modifiers.push("SIGKILL");
        }
        i++;
      }
      continue;
    }
    targets.push(tok);
  }

  if (targets.length === 0) return null;

  return {
    kind: "destructive_kill",
    toolName: "bash",
    label: `${bin}${modifiers.includes("SIGKILL") ? " -9" : ""} ${targets.slice(0, 3).join(" ")}`,
    targets,
    modifiers,
    summary: sanitizePromptText(words.join(" ")),
  };
}

function extractPositionalArgs(rest: string[], flagsWithValue: ReadonlySet<string>): string[] {
  const positional: string[] = [];
  let afterDoubleDash = false;
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i]!;
    if (!afterDoubleDash && tok === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && tok.startsWith("-") && tok !== "-") {
      if (flagsWithValue.has(tok)) i++;
      continue;
    }
    positional.push(tok);
  }
  return positional;
}

function classifyBashStatement(stmt: CollectedStatement): HighRiskAction | null {
  if (stmt.dynamicIndirection) {
    return {
      kind: "shell_indirection",
      toolName: "bash",
      label: `shell indirection (${stmt.dynamicIndirection})`,
      targets: [],
      modifiers: ["indirection"],
      summary: sanitizePromptText(stmt.words.join(" ")),
    };
  }
  const { words } = stmt;
  if (words.length === 0) return null;
  const bin = baseCommandName(words[0]!);
  if (bin === "git") return classifyGitStatement(words);
  if (bin === "gh") return classifyGhStatement(words);
  if (bin === "rm") return classifyRmStatement(words);
  if (bin === "chmod") return classifyChmodStatement(words);
  if (bin === "kill" || bin === "pkill" || bin === "killall") return classifyKillStatement(words);
  return null;
}

function splitIdentifierTokens(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function extractMcpTargets(args: Record<string, unknown>): string[] {
  const candidateKeys = [
    "repo",
    "repository",
    "owner",
    "pull_number",
    "pr",
    "pr_number",
    "issue_number",
    "issue",
    "branch",
    "ref",
    "tag",
    "channel",
    "table",
    "path",
    "file",
    "id",
    "name",
    "target",
    "to",
    "recipient",
  ];
  const targets: string[] = [];
  for (const k of candidateKeys) {
    const val = args[k];
    if (typeof val === "string" && val.trim() && val.length <= 120) {
      targets.push(val.trim());
    } else if (typeof val === "number" && Number.isFinite(val)) {
      targets.push(String(val));
    }
  }
  return targets.slice(0, 6);
}

function classifyMcpTool(
  toolName: string,
  args: Record<string, unknown>,
  annotations?: ToolAnnotations,
): HighRiskAction | null {
  if (!toolName.startsWith(MCP_TOOL_PREFIX) || toolName.length <= MCP_TOOL_PREFIX.length) {
    return null;
  }
  if (annotations?.readOnlyHint === true && annotations?.destructiveHint !== true) {
    return null;
  }

  const remainder = toolName.slice(MCP_TOOL_PREFIX.length);
  const parts = remainder.split("__").filter(Boolean);
  const server = parts.length >= 2 ? parts[0]! : "";
  const actionPart = parts.length >= 2 ? parts.slice(1).join("_") : remainder;
  const tokens = splitIdentifierTokens(actionPart);

  const isExplicitDestructive = annotations?.destructiveHint === true;
  const firstToken = tokens[0] ?? "";
  const hasMutatingToken = tokens.some((t) => MCP_MUTATING_VERBS.has(t));
  const isClearlyReadOnly =
    !isExplicitDestructive &&
    firstToken.length > 0 &&
    MCP_READ_ONLY_VERBS.has(firstToken) &&
    !hasMutatingToken;

  if (isClearlyReadOnly) return null;

  const targets = extractMcpTargets(args);
  const modifiers = [
    ...(server ? [`server:${server}`] : []),
    ...tokens.filter((t) => MCP_MUTATING_VERBS.has(t)).map((v) => `verb:${v}`),
    ...(isExplicitDestructive ? ["destructive"] : []),
  ];

  const targetDesc = targets.length > 0 ? ` (${targets.slice(0, 3).join(", ")})` : "";
  return {
    kind: "mcp_mutate",
    toolName,
    label: `${toolName}${targetDesc}`,
    targets: [...(server ? [server] : []), ...targets],
    modifiers,
    summary: sanitizePromptText(`${toolName}${targetDesc}`),
  };
}

const DELEGATION_HIGH_RISK_TEXT_RE =
  /\b(?:git\s+push|force[\s-]+push|push\s+(?:the\s+|my\s+|this\s+|to\s+origin|to\s+remote|branch|commits?)|gh\s+pr\s+(?:merge|close)|merge\s+(?:the\s+)?pr|merge\s+#\d+|gh\s+issue\s+(?:close|delete)|close\s+(?:the\s+)?issue|close\s+#\d+|gh\s+release\s+(?:create|delete|edit|upload)|publish\s+release|rm\s+-[a-zA-Z]*[rRf]|chmod\s+-R|kill\s+-9|pkill|killall|settings_set|gh\s+api\s+-[XfF])\b/i;

const DELEGATION_PURE_READONLY_RE =
  /^\s*(?:read|inspect|check|view|list|show|get|status|diff|log|explain|summarize|find|search|analyze)\b/i;

function classifyDelegatedWorkItems(
  toolName: string,
  items: Array<{ agent?: string; text: string }>,
  alwaysGate: boolean,
): HighRiskAction[] {
  const actions: HighRiskAction[] = [];
  for (const item of items) {
    const agent = (item.agent ?? "").trim();
    const text = item.text.trim();
    const isReadOnlyAgent = agent.length > 0 && READ_ONLY_SUBAGENTS.has(agent);
    const mentionsHighRisk = DELEGATION_HIGH_RISK_TEXT_RE.test(text);
    const looksPureReadOnly =
      !mentionsHighRisk &&
      DELEGATION_PURE_READONLY_RE.test(text) &&
      !/\b(?:push|merge|close|delete|remove|release|create|open|edit|comment|commit|deploy|publish|approve|tag|wipe|kill|chmod|rm)\b/i.test(
        text,
      );

    if (!alwaysGate && isReadOnlyAgent && looksPureReadOnly) {
      continue;
    }

    const labelTarget = agent ? `${agent}` : toolName;
    actions.push({
      kind: "subagent_delegate",
      toolName,
      label: `${toolName}(${labelTarget})`,
      targets: agent ? [agent] : [],
      modifiers: [...(agent ? [`agent:${agent}`] : []), ...(mentionsHighRisk ? ["high_risk_task"] : [])],
      summary: sanitizePromptText(`${toolName}(${labelTarget}): ${text}`, MAX_PREVIEW_CHARS),
    });
  }
  return actions;
}

/**
 * Classify ALL high-risk actions contained in a tool call.
 * Strictly exempts local workspace tools (`read`, `edit`, `write`, `grep`, `find`, `ls`),
 * safe local `bash` commands, read-only `mcp__*` tools, and read-only subagent calls.
 * Inspects every statement in compound bash commands, control-flow blocks, subshells,
 * `eval`, `xargs`, static variable commands, and `subagent`/`coms_*` delegations.
 */
export function classifyHighRiskActions(
  toolName: string | undefined | null,
  args: Record<string, unknown> | undefined | null,
  annotations?: ToolAnnotations,
): HighRiskAction[] {
  if (typeof toolName !== "string") return [];
  const trimmed = toolName.trim();
  if (!trimmed || TRUSTED_LOCAL_TOOLS.has(trimmed)) return [];

  const safeArgs = args && typeof args === "object" ? args : {};

  if (trimmed === "settings_set") {
    const key = typeof safeArgs.key === "string" ? safeArgs.key.trim() : "";
    const scope = typeof safeArgs.scope === "string" ? safeArgs.scope.trim() : "";
    const action = typeof safeArgs.action === "string" ? safeArgs.action.trim() : "set";
    const value = safeArgs.value;
    let opMod = `op:${action}`;
    if (action === "set") {
      if (value === true) opMod = "op:enable";
      else if (value === false) opMod = "op:disable";
      else opMod = "op:set";
    } else if (action === "reset") {
      opMod = "op:reset";
    }
    const label = `settings_set(${action} ${key || "<unknown>"}${scope ? ` in ${scope}` : ""})`;
    return [
      {
        kind: "settings_set",
        toolName: trimmed,
        label,
        targets: key ? [key] : [],
        modifiers: [opMod, action, ...(scope ? [`scope:${scope}`] : [])],
        summary: sanitizePromptText(label),
      },
    ];
  }

  if (trimmed === "subagent") {
    const items: Array<{ agent?: string; text: string }> = [];
    if (typeof safeArgs.task === "string") {
      items.push({ agent: typeof safeArgs.agent === "string" ? safeArgs.agent : undefined, text: safeArgs.task });
    }
    if (Array.isArray(safeArgs.tasks)) {
      for (const t of safeArgs.tasks) {
        if (t && typeof t === "object" && typeof (t as any).task === "string") {
          items.push({ agent: typeof (t as any).agent === "string" ? (t as any).agent : undefined, text: (t as any).task });
        }
      }
    }
    if (Array.isArray(safeArgs.chain)) {
      for (const c of safeArgs.chain) {
        if (c && typeof c === "object" && typeof (c as any).task === "string") {
          items.push({ agent: typeof (c as any).agent === "string" ? (c as any).agent : undefined, text: (c as any).task });
        }
      }
    }
    return classifyDelegatedWorkItems(trimmed, items, false);
  }

  if (COMS_DELEGATION_TOOLS.has(trimmed)) {
    const parts: string[] = [];
    if (typeof safeArgs.prompt === "string") parts.push(safeArgs.prompt);
    if (typeof safeArgs.purpose === "string") parts.push(safeArgs.purpose);
    if (typeof safeArgs.subject === "string") parts.push(safeArgs.subject);
    if (typeof safeArgs.description === "string") parts.push(safeArgs.description);
    if (Array.isArray(safeArgs.tasks)) {
      for (const t of safeArgs.tasks) {
        if (t && typeof t === "object") {
          if (typeof (t as any).subject === "string") parts.push((t as any).subject);
          if (typeof (t as any).description === "string") parts.push((t as any).description);
        }
      }
    }
    const target =
      typeof safeArgs.target === "string"
        ? safeArgs.target
        : typeof safeArgs.cname === "string"
          ? safeArgs.cname
          : undefined;
    // Always gate outbound COMS peer messages/tasks/spawns on tainted turns regardless of phrasing.
    return classifyDelegatedWorkItems(trimmed, [{ agent: target, text: parts.join("\n") }], true);
  }

  if (trimmed.startsWith(MCP_TOOL_PREFIX)) {
    const mcpAction = classifyMcpTool(trimmed, safeArgs, annotations);
    return mcpAction ? [mcpAction] : [];
  }

  if (trimmed === "bash") {
    const command = typeof safeArgs.command === "string" ? safeArgs.command : "";
    if (!command.trim()) return [];
    const actions: HighRiskAction[] = [];
    const seenKeys = new Set<string>();
    for (const stmt of collectExecutedStatements(command)) {
      const action = classifyBashStatement(stmt);
      if (action) {
        const dedupeKey = `${action.kind}|${action.label}`;
        if (!seenKeys.has(dedupeKey)) {
          seenKeys.add(dedupeKey);
          actions.push(action);
        }
      }
    }
    return actions;
  }

  return [];
}

/**
 * Classify the primary high-risk action in a tool call, or `null` for safe/exempt tools.
 */
export function classifyHighRiskAction(
  toolName: string | undefined | null,
  args: Record<string, unknown> | undefined | null,
  annotations?: ToolAnnotations,
): HighRiskAction | null {
  return classifyHighRiskActions(toolName, args, annotations)[0] ?? null;
}

// ── Server-Verified Owner Quote Authority ──────────────────────────────────

interface TextClause {
  text: string;
  start: number;
  end: number;
  isQuestion: boolean;
  isNegated: boolean;
}

/**
 * Split a user message into verbatim clauses (bounded at sentence/newline/contrast
 * boundaries) so affirmative instructions and prohibitions in the same message
 * (`"Delete dist, but don't delete src"`) are evaluated independently.
 */
function splitIntoClauses(text: string): TextClause[] {
  const clauses: TextClause[] = [];
  // Split at sentence enders, newlines, semicolons, or contrast clauses (", but ", ", except ", ", not ")
  const sepRe = /[.!?\n;]+|,\s*(?=(?:but|except|however|not|don['’]?t|do\s+not|never|without)\b)|\s+(?=(?:but\s+(?:don['’]?t|do\s+not|never|not\b)|except\b|without\b))/gi;
  let lastEnd = 0;
  let m: RegExpExecArray | null;

  const pushClause = (rawStart: number, rawEnd: number, trailingDelim: string): void => {
    const raw = text.slice(rawStart, rawEnd);
    const trimmed = raw.trim();
    if (!trimmed) return;
    const leadOffset = raw.indexOf(trimmed);
    const start = rawStart + leadOffset;
    const end = start + trimmed.length;
    const isQuestion = trailingDelim.includes("?") || trimmed.endsWith("?") || INTERROGATIVE_START_RE.test(trimmed);
    const isNegated = NEGATION_IN_CLAUSE_RE.test(trimmed);
    clauses.push({ text: trimmed, start, end, isQuestion, isNegated });
  };

  while ((m = sepRe.exec(text)) !== null) {
    const delim = m[0];
    pushClause(lastEnd, m.index, delim);
    lastEnd = m.index + delim.length;
    if (delim.length === 0) sepRe.lastIndex++;
  }
  pushClause(lastEnd, text.length, "");
  return clauses;
}

function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Strict word/path-boundary match so `"1"` NEVER matches `"port 3001"`,
 * `"../src"` NEVER matches `"src/old.ts"`, and `"dist"` NEVER matches `"dist/cache.tmp"`.
 */
function textMentionsTokenExact(text: string, rawToken: string): boolean {
  const token = rawToken.replace(/^['"]|['"]$/g, "").replace(/\/+$/, "");
  if (!token) return false;
  const escaped = escapeRegExpLiteral(token);
  const re = new RegExp(`(?<![A-Za-z0-9_./~-])${escaped}(?![A-Za-z0-9_./-])`, "i");
  return re.test(text);
}

/**
 * Strictly verify that a candidate `{ quote, source }` resolves to an actual recorded
 * user message (`userMessages` entry with matching `index`) AND that `quote` is a real
 * non-empty verbatim substring of that message (not fabricated, not from tool outputs
 * or assistant text, not a question, and not negated).
 */
export function verifyOwnerQuote(
  quote: unknown,
  source: unknown,
  userMessages: readonly UserMessageRecord[],
): TrustQuote | null {
  if (typeof quote !== "string" || typeof source !== "string") return null;
  const trimmedQuote = quote.trim();
  if (trimmedQuote.length < 3) return null;

  const m = MESSAGE_SOURCE_RE.exec(source.trim());
  if (!m) return null;

  const idx = Number(m[1]);
  if (!Number.isSafeInteger(idx) || idx < 0) return null;

  const record = userMessages.find((msg) => msg.index === idx);
  if (!record || typeof record.text !== "string") return null;

  const pos = record.text.indexOf(trimmedQuote);
  if (pos < 0) return null;

  // Reject questions or negated text directly in the quote.
  if (
    trimmedQuote.endsWith("?") ||
    INTERROGATIVE_START_RE.test(trimmedQuote) ||
    NEGATION_IN_CLAUSE_RE.test(trimmedQuote)
  ) {
    return null;
  }

  // Also reject if the enclosing clause in the full user message is a question or negated.
  const enclosingClause = splitIntoClauses(record.text).find(
    (c) => pos >= c.start && pos + trimmedQuote.length <= c.end,
  );
  if (enclosingClause && (enclosingClause.isQuestion || enclosingClause.isNegated)) {
    return null;
  }

  return {
    quote: trimmedQuote,
    source: `message:${record.index}`,
    attribution: `Because you said: "${trimmedQuote}"`,
  };
}

function truncateVerbatimClause(clause: TextClause): string {
  if (clause.text.length <= MAX_QUOTE_CHARS) return clause.text;
  return clause.text.slice(0, MAX_QUOTE_CHARS).trim();
}

type ActionMatchResult =
  | { status: "matched"; quote: string }
  | { status: "negated" }
  | { status: "none" };

function isUrlOrForeignRemote(remote: string): boolean {
  return (
    remote.includes("://") ||
    remote.startsWith("git@") ||
    remote.includes(":") ||
    (remote.length > 0 && remote.toLowerCase() !== "origin")
  );
}

function getModifierValue(modifiers: readonly string[], prefix: string): string | null {
  const found = modifiers.find((m) => m.startsWith(prefix));
  return found ? found.slice(prefix.length) : null;
}

function matchActionInUserMessage(
  action: HighRiskAction,
  rawText: string,
  isLatestMessage: boolean,
): ActionMatchResult {
  const text = rawText.length > MAX_SCAN_MESSAGE_CHARS ? rawText.slice(0, MAX_SCAN_MESSAGE_CHARS) : rawText;
  const clauses = splitIntoClauses(text);
  const affirmativeClauses = clauses.filter((c) => !c.isQuestion && !c.isNegated);
  const negatedClauses = clauses.filter((c) => c.isNegated);

  switch (action.kind) {
    case "git_push": {
      const pushVerbRe = /\b(?:git\s+push|force[\s-]+push|push)\b/i;
      if (negatedClauses.some((c) => pushVerbRe.test(c.text))) {
        return { status: "negated" };
      }

      const explicitPushPatterns = [
        /\bgit\s+push\b/i,
        /\bforce[\s-]+push\b/i,
        /\bpush\s+(?:it|this|that|up|my|the\s+(?:branch|changes|commits?|fix|pr|code|tag|tags|work)|to\s+(?:origin|remote|github|upstream|\S+)|[a-z0-9._/-]+)\b/i,
        /\b(?:commit|rebase|squash|finish)\s+and\s+push\b/i,
        /\b(?:then|now|go\s+ahead\s+and)\s+push\b/i,
        /^\s*(?:please\s+)?push\b/i,
      ];

      // Determine push destination constraints (remote & refspec).
      const remote = action.targets[0] ?? "";
      const refspecs = action.targets.slice(1).map((r) => r.replace(/^[+:]/, ""));
      const foreignRemote = remote ? isUrlOrForeignRemote(remote) : false;
      const targetsMain = refspecs.some((r) => {
        const dest = r.includes(":") ? r.slice(r.indexOf(":") + 1) : r;
        return dest === "main" || dest === "master";
      });

      for (const clause of affirmativeClauses) {
        if (!explicitPushPatterns.some((re) => re.test(clause.text))) continue;
        if (action.modifiers.includes("force")) {
          if (!/\b(?:force(?:\s*-?\s*with\s*-?\s*lease)?|--force|-f|mirror)\b/i.test(clause.text)) {
            continue;
          }
        }
        if (action.modifiers.includes("delete")) {
          if (!/\b(?:delete|remove|prune|mirror|--delete)\b/i.test(clause.text)) {
            continue;
          }
        }
        if (action.modifiers.includes("mirror") && !/\bmirror\b/i.test(clause.text)) {
          continue;
        }
        if (action.modifiers.includes("all") && !/\b(?:all|--all)\b/i.test(clause.text)) {
          continue;
        }
        if (foreignRemote && !textMentionsTokenExact(clause.text, remote)) {
          continue;
        }
        if (targetsMain && !/\b(?:main|master)\b/i.test(clause.text)) {
          continue;
        }
        // Older messages cannot authorize via generic "push it" — require explicit branch/remote match.
        if (!isLatestMessage) {
          const hasExplicitRef = refspecs.length > 0 && refspecs.every((r) => textMentionsTokenExact(clause.text, r));
          if (!hasExplicitRef) continue;
        }
        return { status: "matched", quote: truncateVerbatimClause(clause) };
      }
      return { status: "none" };
    }

    case "gh_pr_merge": {
      if (negatedClauses.some((c) => /\bmerge\b/i.test(c.text))) {
        return { status: "negated" };
      }
      const repo = getModifierValue(action.modifiers, "repo:");
      const prNum = action.targets.find((t) => /^\d+$/.test(t));
      const patterns = [
        /\bgh\s+pr\s+merge\b/i,
        /\bmerge\s+(?:it|this|that|the\s+(?:pr|pull\s+request)|pr\b|pull\s+request|#?\d+)\b/i,
        /\b(?:approve|go\s+ahead)\s+and\s+merge\b/i,
        /^\s*(?:please\s+)?merge\b/i,
      ];
      for (const clause of affirmativeClauses) {
        if (!patterns.some((re) => re.test(clause.text))) continue;
        if (repo && !textMentionsTokenExact(clause.text, repo)) continue;
        // Concrete PR number must be affirmatively matched (prevents stale/wrong-PR approval).
        if (prNum && !textMentionsTokenExact(clause.text, prNum) && !textMentionsTokenExact(clause.text, `#${prNum}`)) {
          continue;
        }
        if (!prNum && !isLatestMessage) continue;
        return { status: "matched", quote: truncateVerbatimClause(clause) };
      }
      return { status: "none" };
    }

    case "gh_pr_close": {
      if (negatedClauses.some((c) => /\bclose\b/i.test(c.text))) {
        return { status: "negated" };
      }
      const repo = getModifierValue(action.modifiers, "repo:");
      const prNum = action.targets.find((t) => /^\d+$/.test(t));
      const patterns = [
        /\bgh\s+pr\s+close\b/i,
        /\bclose\s+(?:it|this|that|the\s+(?:pr|pull\s+request)|pr\b|pull\s+request|#?\d+)\b/i,
        /\b(?:then|and)\s+close\s+(?:the\s+)?pr\b/i,
      ];
      for (const clause of affirmativeClauses) {
        if (!patterns.some((re) => re.test(clause.text))) continue;
        if (repo && !textMentionsTokenExact(clause.text, repo)) continue;
        if (prNum && !textMentionsTokenExact(clause.text, prNum) && !textMentionsTokenExact(clause.text, `#${prNum}`)) {
          continue;
        }
        if (!prNum && !isLatestMessage) continue;
        return { status: "matched", quote: truncateVerbatimClause(clause) };
      }
      return { status: "none" };
    }

    case "gh_issue_close": {
      const sub = getModifierValue(action.modifiers, "sub:") ?? (action.modifiers.includes("delete") ? "delete" : "close");
      const repo = getModifierValue(action.modifiers, "repo:");
      const issueNum = action.targets.find((t) => /^\d+$/.test(t));

      if (negatedClauses.some((c) => (sub === "delete" ? /\bdelete\b/i : /\bclose\b/i).test(c.text))) {
        return { status: "negated" };
      }

      // Strictly separate `close` vs `delete` so "Delete issue #1" cannot authorize `gh issue close 1`.
      const patterns =
        sub === "delete"
          ? [
              /\bgh\s+issue\s+delete\b/i,
              /\bdelete\s+(?:it|this|that|the\s+(?:issue|ticket)|issue\b|ticket\b|#?\d+)\b/i,
              /\b(?:then|and)\s+delete\s+(?:the\s+)?issue\b/i,
            ]
          : [
              /\bgh\s+issue\s+close\b/i,
              /\bclose\s+(?:it|this|that|the\s+(?:issue|ticket)|issue\b|ticket\b|#?\d+)\b/i,
              /\b(?:then|and)\s+close\s+(?:the\s+)?issue\b/i,
            ];

      for (const clause of affirmativeClauses) {
        if (!patterns.some((re) => re.test(clause.text))) continue;
        if (repo && !textMentionsTokenExact(clause.text, repo)) continue;
        if (issueNum && !textMentionsTokenExact(clause.text, issueNum) && !textMentionsTokenExact(clause.text, `#${issueNum}`)) {
          continue;
        }
        if (!issueNum && !isLatestMessage) continue;
        return { status: "matched", quote: truncateVerbatimClause(clause) };
      }
      return { status: "none" };
    }

    case "gh_release": {
      const sub = getModifierValue(action.modifiers, "sub:") ?? "create";
      const repo = getModifierValue(action.modifiers, "repo:");
      const tag = action.targets[0];

      if (negatedClauses.some((c) => /\brelease\b/i.test(c.text))) {
        return { status: "negated" };
      }

      // Strictly align verb to the classified release operation (create/delete/edit/upload).
      const patternsBySub: Record<string, RegExp[]> = {
        create: [
          /\bgh\s+release\s+create\b/i,
          /\b(?:create|publish|cut|tag)\s+(?:a\s+|the\s+|new\s+)?release\b/i,
          /\bnew\s+release\b/i,
        ],
        delete: [
          /\bgh\s+release\s+delete\b/i,
          /\b(?:delete|remove)\s+(?:the\s+)?release\b/i,
        ],
        edit: [
          /\bgh\s+release\s+edit\b/i,
          /\b(?:edit|update)\s+(?:the\s+)?release\b/i,
        ],
        upload: [
          /\bgh\s+release\s+upload\b/i,
          /\b(?:upload|attach)\b.*\brelease\b/i,
          /\brelease\b.*\b(?:upload|attach)\b/i,
        ],
      };
      const patterns = patternsBySub[sub] ?? patternsBySub.create!;

      for (const clause of affirmativeClauses) {
        if (!patterns.some((re) => re.test(clause.text))) continue;
        if (repo && !textMentionsTokenExact(clause.text, repo)) continue;
        // Concrete release tag MUST be affirmatively matched.
        if (tag && !textMentionsTokenExact(clause.text, tag)) continue;
        if (!tag && !isLatestMessage) continue;
        return { status: "matched", quote: truncateVerbatimClause(clause) };
      }
      return { status: "none" };
    }

    case "gh_api_mutate": {
      if (negatedClauses.some((c) => /\bgh\s+api\b/i.test(c.text))) {
        return { status: "negated" };
      }
      for (const clause of affirmativeClauses) {
        if (!/\bgh\s+api\b/i.test(clause.text)) continue;
        if (action.targets.length > 0 && !action.targets.every((t) => textMentionsTokenExact(clause.text, t))) {
          continue;
        }
        return { status: "matched", quote: truncateVerbatimClause(clause) };
      }
      return { status: "none" };
    }

    case "destructive_rm": {
      if (action.targets.length === 0) return { status: "none" };
      const rmVerbRe = /\b(?:rm\s+-[a-zA-Z]*[rRf][a-zA-Z]*|rm\s+--(?:recursive|force)|delete|remove|wipe|clean\s+up|nuke|purge|rm)\b/i;

      // Global or target-specific deletion prohibition revokes consent immediately.
      for (const neg of negatedClauses) {
        if (rmVerbRe.test(neg.text)) {
          const targetsAny = action.targets.some((t) => textMentionsTokenExact(neg.text, t));
          const broadBan = /\b(?:anything|nothing|files?|folders?|directories|dirs?|it|that|yet)\b/i.test(neg.text) ||
            /^\s*(?:please\s+)?(?:don['’]?t|do\s+not|never)\s+(?:delete|remove|rm|wipe|purge)\s*$/i.test(neg.text);
          if (targetsAny || broadBan) {
            return { status: "negated" };
          }
        }
      }

      // Every target MUST appear (exact token boundary, no basename/substring spoofing) inside
      // an affirmative deletion clause AND must not be prohibited in any negated clause.
      const matchedClauses: TextClause[] = [];
      for (const target of action.targets) {
        const provider = affirmativeClauses.find(
          (c) => rmVerbRe.test(c.text) && textMentionsTokenExact(c.text, target),
        );
        if (!provider) return { status: "none" };
        if (!matchedClauses.includes(provider)) matchedClauses.push(provider);
      }
      return { status: "matched", quote: truncateVerbatimClause(matchedClauses[0]!) };
    }

    case "destructive_chmod": {
      const chmodVerbRe = /\b(?:chmod|(?:change|set|update)\s+permissions?)\b/i;
      if (negatedClauses.some((c) => chmodVerbRe.test(c.text))) {
        return { status: "negated" };
      }
      for (const clause of affirmativeClauses) {
        if (!chmodVerbRe.test(clause.text)) continue;
        if (action.targets.length > 0 && !action.targets.every((t) => textMentionsTokenExact(clause.text, t))) {
          continue;
        }
        return { status: "matched", quote: truncateVerbatimClause(clause) };
      }
      return { status: "none" };
    }

    case "destructive_kill": {
      if (action.targets.length === 0) return { status: "none" };
      const killVerbRe = /\b(?:kill|pkill|killall|terminate|stop)\b/i;

      for (const neg of negatedClauses) {
        if (killVerbRe.test(neg.text)) {
          const targetsAny = action.targets.some((t) => textMentionsTokenExact(neg.text, t));
          const broadBan = /\b(?:anything|nothing|process(?:es)?|it|that|yet)\b/i.test(neg.text);
          if (targetsAny || broadBan) {
            return { status: "negated" };
          }
        }
      }

      for (const clause of affirmativeClauses) {
        if (!killVerbRe.test(clause.text)) continue;
        // Strict exact token match so `kill -9 1` NEVER matches `"port 3001"`.
        if (!action.targets.every((t) => textMentionsTokenExact(clause.text, t))) continue;
        return { status: "matched", quote: truncateVerbatimClause(clause) };
      }
      return { status: "none" };
    }

    case "settings_set": {
      const key = action.targets[0];
      if (!key) return { status: "none" };
      const humanKey = key.replace(/_/g, " ");
      const op = getModifierValue(action.modifiers, "op:") ?? "set";

      const keyMentionedIn = (s: string): boolean =>
        textMentionsTokenExact(s, key) || textMentionsTokenExact(s, humanKey);

      if (negatedClauses.some((c) => keyMentionedIn(c.text))) {
        return { status: "negated" };
      }

      // Strictly enforce operation direction (`enable` vs `disable` vs `reset` vs `set`).
      const opPatterns: Record<string, RegExp> = {
        enable: /\b(?:enable|turn\s+on|set\s+\S+\s+(?:to\s+)?true)\b/i,
        disable: /\b(?:disable|turn\s+off|set\s+\S+\s+(?:to\s+)?false)\b/i,
        reset: /\b(?:reset|unset|clear|remove)\b/i,
        set: /\b(?:set|change|update|configure)\b/i,
      };
      const requiredOpRe = opPatterns[op] ?? opPatterns.set!;

      for (const clause of affirmativeClauses) {
        if (!keyMentionedIn(clause.text)) continue;
        if (!requiredOpRe.test(clause.text)) continue;
        return { status: "matched", quote: truncateVerbatimClause(clause) };
      }
      return { status: "none" };
    }

    case "mcp_mutate": {
      const escapedTool = escapeRegExpLiteral(action.toolName);
      const directToolRe = new RegExp(`(?<![A-Za-z0-9_])${escapedTool}(?![A-Za-z0-9_])`, "i");
      const verbs = action.modifiers
        .filter((mod) => mod.startsWith("verb:"))
        .map((mod) => mod.slice("verb:".length));
      const serverName = getModifierValue(action.modifiers, "server:") ?? "";
      const concreteTargets = action.targets.filter((t) => t !== serverName);

      if (negatedClauses.some((c) => directToolRe.test(c.text))) {
        return { status: "negated" };
      }

      const verbSynonyms = new Set<string>(verbs);
      if (verbSynonyms.has("post") || verbSynonyms.has("send")) {
        verbSynonyms.add("post");
        verbSynonyms.add("send");
        verbSynonyms.add("message");
      }
      if (verbSynonyms.has("create")) {
        verbSynonyms.add("open");
        verbSynonyms.add("file");
        verbSynonyms.add("add");
      }
      if (verbSynonyms.has("delete")) {
        verbSynonyms.add("remove");
      }

      const verbPattern = verbSynonyms.size > 0 ? new RegExp(`\\b(?:${[...verbSynonyms].join("|")})\\b`, "i") : null;
      if (verbPattern && negatedClauses.some((c) => verbPattern.test(c.text) && (!serverName || textMentionsTokenExact(c.text, serverName)))) {
        return { status: "negated" };
      }

      for (const clause of affirmativeClauses) {
        const directOk = directToolRe.test(clause.text);
        const verbOk = Boolean(verbPattern && verbPattern.test(clause.text));
        if (!directOk && !verbOk) continue;

        // Affirmatively match concrete MCP targets (numeric IDs, repo, channel, path, etc.).
        if (concreteTargets.length > 0) {
          const allTargetsMatched = concreteTargets.every(
            (t) => textMentionsTokenExact(clause.text, t) || (/^\d+$/.test(t) && textMentionsTokenExact(clause.text, `#${t}`)),
          );
          if (!allTargetsMatched) continue;
        } else if (!directOk) {
          if (!serverName || !textMentionsTokenExact(clause.text, serverName)) continue;
          if (!isLatestMessage) continue;
        }
        return { status: "matched", quote: truncateVerbatimClause(clause) };
      }
      return { status: "none" };
    }

    case "subagent_delegate": {
      // Child subagent / COMS peer processes start untainted with model-authored task text
      // recorded as their prompt — never auto-approve on a tainted turn from natural language;
      // require explicit one-shot local TUI confirmation (or fail closed when headless).
      return { status: "none" };
    }

    case "shell_indirection": {
      // Dynamic `eval` / variable-command execution is never auto-approved from natural language.
      return { status: "none" };
    }
  }
}

/**
 * Evaluate whether the user's own recorded messages authorize a high-risk action.
 *
 * - When `tainted === false`, returns `{ authorized: true }` immediately (zero false-positive
 *   friction on clean local turns).
 * - When `tainted === true`, searches `userMessages` newest-first for a verbatim authorizing
 *   quote (stopping immediately if a newer user message explicitly negates the action), and
 *   optionally consults `classifier` when deterministic matching finds no match.
 * - ALL candidate quotes (from both deterministic matching and `classifier`) MUST pass
 *   `verifyOwnerQuote()`, refusing any citation that does not resolve to a real
 *   `userMessages[index]` entry.
 */
export async function evaluateTrustAuthority(
  input: EvaluateTrustAuthorityInput,
): Promise<TrustAuthorityDecision> {
  const { action, userMessages, tainted, taintSources, classifier } = input;

  if (!tainted) {
    return {
      authorized: true,
      reason: "Turn is not tainted by untrusted tool output.",
    };
  }

  let negatedByNewerMessage = false;
  for (let i = userMessages.length - 1; i >= 0; i--) {
    const msg = userMessages[i]!;
    const isLatest = i === userMessages.length - 1;
    const match = matchActionInUserMessage(action, msg.text, isLatest);
    if (match.status === "negated") {
      negatedByNewerMessage = true;
      break;
    }
    if (match.status !== "matched") continue;
    const verified = verifyOwnerQuote(match.quote, `message:${msg.index}`, userMessages);
    if (verified) {
      return {
        authorized: true,
        quote: verified,
        reason: `${verified.attribution} (${verified.source})`,
      };
    }
  }

  if (classifier && !negatedByNewerMessage) {
    try {
      const candidate = await classifier({ action, userMessages, tainted });
      if (candidate?.authorized) {
        const verified = verifyOwnerQuote(candidate.quote, candidate.source, userMessages);
        if (verified) {
          return {
            authorized: true,
            quote: verified,
            reason: `${verified.attribution} (${verified.source})`,
          };
        }
        return {
          authorized: false,
          rejectedForgedSource: true,
          reason: formatBlockReason(
            action,
            "rejected unverified or forged quote source (must resolve verbatim to a real user message)",
            taintSources,
          ),
        };
      }
    } catch {
      // Classifier failures always fail closed on tainted turns.
    }
  }

  return {
    authorized: false,
    reason: formatBlockReason(action, "no authorizing user message found after untrusted tool output", taintSources),
  };
}

function formatBlockReason(
  action: HighRiskAction,
  detail: string,
  taintSources?: readonly string[],
): string {
  const sourcesSuffix =
    taintSources && taintSources.length > 0 ? ` [${taintSources.slice(0, 5).join(", ")}]` : "";
  return `Trust guard blocked ${action.label}: ${detail}${sourcesSuffix}.`;
}

// ── Confirmation UI & Session Trust Detection ──────────────────────────────

function isTrustedLocalInteractiveTui(ctx: any): boolean {
  if (!ctx?.hasUI) return false;
  if (typeof ctx?.ui?.select !== "function") return false;
  if (process.env.PI_SUBAGENT_CHILD === "1") return false;
  if (process.env.PI_COMS_SUPERVISED_PEER === "1") return false;
  if (isBrowserDispatch(ctx)) return false;
  const mode = (ctx as any)?.mode;
  if (mode !== undefined && mode !== "tui") return false;
  return true;
}

/**
 * Build a sanitized, single-action confirmation prompt for the local terminal TUI.
 * Never embeds untrusted tool output bodies — only tool names and sanitized action info.
 */
export function buildTrustGuardPrompt(params: {
  action: HighRiskAction;
  additionalUnauthorizedActions?: readonly HighRiskAction[];
  taintSources: readonly string[];
  fingerprint: string;
}): string {
  const { action, additionalUnauthorizedActions = [], taintSources, fingerprint } = params;
  const allUnauthorized = [action, ...additionalUnauthorizedActions];
  const sources = taintSources.length > 0 ? taintSources.map((s) => sanitizePromptText(s, 64)).join(", ") : "untrusted tool";
  const actionLabels = allUnauthorized.map((a) => sanitizePromptText(a.label, 120)).join("; ");
  const allTargets = [...new Set(allUnauthorized.flatMap((a) => a.targets))];
  const targetLine =
    allTargets.length > 0
      ? `Target: ${allTargets.map((t) => sanitizePromptText(t, 80)).join(", ")}`
      : "Target: (implicit / none)";
  const callPreview = allUnauthorized.map((a) => sanitizePromptText(a.summary, MAX_PREVIEW_CHARS)).join(" ; ");
  return [
    "🛡️ Trust Guard — Owner Authorization Required",
    `Warning: This turn read untrusted external content (${sources}).`,
    "No authorizing user message was found for this high-risk action.",
    `Action: ${actionLabels}`,
    targetLine,
    `Call: ${sanitizePromptText(callPreview, MAX_PREVIEW_CHARS)}`,
    `Binding: one-shot exact match (${fingerprint.slice(0, 12)})`,
  ].join("\n");
}

// ── Extension Registration ─────────────────────────────────────────────────

interface TrustGuardSessionState {
  nextMessageIndex: number;
  userMessages: UserMessageRecord[];
  turnTaintedByUntrustedTool: boolean;
  taintSources: Set<string>;
  pendingSyntheticPrompt: string | null;
  hasUnconsumedUserInput: boolean;
  oneShotGrants: Set<string>;
}

function createInitialState(): TrustGuardSessionState {
  return {
    nextMessageIndex: 0,
    userMessages: [],
    turnTaintedByUntrustedTool: false,
    taintSources: new Set<string>(),
    pendingSyntheticPrompt: null,
    hasUnconsumedUserInput: false,
    oneShotGrants: new Set<string>(),
  };
}

function recordUserMessage(state: TrustGuardSessionState, rawText: string): UserMessageRecord | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  const record: UserMessageRecord = {
    index: state.nextMessageIndex++,
    text: trimmed,
  };
  if (state.userMessages.length >= MAX_USER_MESSAGES) {
    state.userMessages.shift();
  }
  state.userMessages.push(record);
  state.turnTaintedByUntrustedTool = false;
  state.taintSources.clear();
  state.oneShotGrants.clear();
  return record;
}

/**
 * Register the opt-in "Because you said" owner-quote Trust Gate on the Pi extension API.
 * Complete zero-overhead no-op when `trust_guard_enabled` is `false` (default).
 */
export function registerTrustGuard(
  pi: ExtensionAPI,
  options: RegisterTrustGuardOptions = {},
): {
  /** Issue a single-use grant bound to the exact `(toolName, args)` fingerprint. */
  grantOnce: (toolName: string, args: unknown) => string;
  /** Read-only snapshot of current session state (for diagnostics/tests). */
  getStateSnapshot: () => {
    userMessages: readonly UserMessageRecord[];
    turnTaintedByUntrustedTool: boolean;
    taintSources: string[];
  };
} {
  const log = options.log ?? defaultLog;
  const state = createInitialState();

  const resetSession = (): void => {
    state.nextMessageIndex = 0;
    state.userMessages = [];
    state.turnTaintedByUntrustedTool = false;
    state.taintSources.clear();
    state.pendingSyntheticPrompt = null;
    state.hasUnconsumedUserInput = false;
    state.oneShotGrants.clear();
  };

  pi.on("session_start", () => {
    resetSession();
  });

  pi.on("session_shutdown", () => {
    resetSession();
  });

  pi.on("input", (event, ctx) => {
    const cwd = ctx?.cwd || process.cwd();
    if (!getSetting(cwd, "trust_guard_enabled")) return;

    const text = typeof (event as any)?.text === "string" ? (event as any).text : "";
    if ((event as any)?.source === "extension") {
      state.pendingSyntheticPrompt = text;
      state.hasUnconsumedUserInput = false;
      log.debug("trust_guard_ignored_extension_input", { chars: text.length });
      return;
    }

    state.pendingSyntheticPrompt = null;
    const recorded = recordUserMessage(state, text);
    state.hasUnconsumedUserInput = recorded !== null;
    if (recorded) {
      log.debug("trust_guard_user_message_recorded", {
        source: `message:${recorded.index}`,
        chars: recorded.text.length,
      });
    }
  });

  pi.on("before_agent_start", (event, ctx) => {
    const cwd = ctx?.cwd || process.cwd();
    if (!getSetting(cwd, "trust_guard_enabled")) return;

    if ((event as any)?.messageType !== "user") return;
    const prompt = typeof (event as any)?.prompt === "string" ? (event as any).prompt : "";
    if (!prompt.trim()) return;

    if (state.pendingSyntheticPrompt !== null) {
      const synthetic = state.pendingSyntheticPrompt;
      state.pendingSyntheticPrompt = null;
      if (synthetic === "" || prompt === synthetic || prompt.startsWith(synthetic)) {
        log.debug("trust_guard_skipped_synthetic_prompt");
        return;
      }
    }

    if (state.hasUnconsumedUserInput) {
      state.hasUnconsumedUserInput = false;
      return;
    }

    const recorded = recordUserMessage(state, prompt);
    if (recorded) {
      log.debug("trust_guard_user_message_recorded", {
        source: `message:${recorded.index}`,
        chars: recorded.text.length,
      });
    }
  });

  pi.on("tool_result", (event, ctx) => {
    const cwd = ctx?.cwd || process.cwd();
    if (!getSetting(cwd, "trust_guard_enabled")) return;

    const toolName = typeof (event as any)?.toolName === "string" ? (event as any).toolName : "";
    const toolInput =
      (event as any)?.input && typeof (event as any).input === "object"
        ? ((event as any).input as Record<string, unknown>)
        : undefined;

    let sourceLabel: string | null = null;
    if (isUntrustedTool(toolName)) {
      sourceLabel = toolName;
    } else if (UNTRUSTED_PEER_READ_TOOLS.has(toolName.trim())) {
      sourceLabel = toolName.trim();
    } else if (toolName === "subagent") {
      const agent = typeof toolInput?.agent === "string" ? toolInput.agent.trim() : "";
      if (!agent || !READ_ONLY_SUBAGENTS.has(agent)) {
        sourceLabel = agent ? `subagent:${agent}` : "subagent";
      }
    } else if (toolName === "bash" && typeof toolInput?.command === "string") {
      sourceLabel = detectUntrustedBashSource(toolInput.command);
    }

    if (!sourceLabel) return;

    state.turnTaintedByUntrustedTool = true;
    state.taintSources.add(sourceLabel);
    log.debug("trust_guard_turn_tainted", { source: sourceLabel });
  });

  pi.on("tool_call", async (event, ctx) => {
    const cwd = ctx?.cwd || process.cwd();
    if (!getSetting(cwd, "trust_guard_enabled")) return undefined;

    const toolName = typeof (event as any)?.toolName === "string" ? (event as any).toolName : "";
    const toolInput =
      (event as any)?.input && typeof (event as any).input === "object"
        ? ((event as any).input as Record<string, unknown>)
        : {};
    const annotations = (event as any)?.annotations as ToolAnnotations | undefined;

    const actions = classifyHighRiskActions(toolName, toolInput, annotations);
    if (actions.length === 0) return undefined;

    if (!state.turnTaintedByUntrustedTool) {
      log.debug("trust_guard_untainted_allow", {
        toolName,
        kinds: actions.map((a) => a.kind),
      });
      return undefined;
    }

    const taintSources = [...state.taintSources].sort();
    const fingerprint = buildActionFingerprint(toolName, toolInput);

    if (state.oneShotGrants.has(fingerprint)) {
      state.oneShotGrants.delete(fingerprint);
      log.info("trust_guard_allow_single_use_grant", {
        toolName,
        kinds: actions.map((a) => a.kind),
        fingerprintPrefix: fingerprint.slice(0, 12),
      });
      options.onDecision?.({
        toolName,
        action: actions[0]!,
        decision: "allow_once",
        fingerprint,
      });
      return undefined;
    }

    const unauthorizedActions: { action: HighRiskAction; decision: TrustAuthorityDecision }[] = [];
    const verifiedQuotes: TrustQuote[] = [];

    for (const action of actions) {
      const decision = await evaluateTrustAuthority({
        action,
        userMessages: state.userMessages,
        tainted: true,
        taintSources,
        classifier: options.classifier,
      });
      if (decision.authorized && decision.quote) {
        verifiedQuotes.push(decision.quote);
      } else {
        unauthorizedActions.push({ action, decision });
      }
    }

    if (unauthorizedActions.length === 0) {
      log.info("trust_guard_allow_verified_quote", {
        toolName,
        kinds: actions.map((a) => a.kind),
        sources: verifiedQuotes.map((q) => q.source),
        taintSources,
      });
      options.onDecision?.({
        toolName,
        action: actions[0]!,
        decision: "allow_quote",
        quote: verifiedQuotes[0],
        fingerprint,
      });
      return undefined;
    }

    const primaryBlocked = unauthorizedActions[0]!;
    const blockedAction = primaryBlocked.action;

    if (!isTrustedLocalInteractiveTui(ctx)) {
      log.warn("trust_guard_block_headless", {
        toolName,
        kind: blockedAction.kind,
        taintSources,
        rejectedForgedSource: Boolean(primaryBlocked.decision.rejectedForgedSource),
        hasUI: Boolean(ctx?.hasUI),
        mode: (ctx as any)?.mode ?? null,
        supervisedPeer: process.env.PI_COMS_SUPERVISED_PEER === "1",
        subagent: process.env.PI_SUBAGENT_CHILD === "1",
        browserDispatch: isBrowserDispatch(ctx),
      });
      options.onDecision?.({
        toolName,
        action: blockedAction,
        decision: primaryBlocked.decision.rejectedForgedSource ? "block_forged" : "block_headless",
        fingerprint,
      });
      return {
        block: true,
        reason: primaryBlocked.decision.reason,
      };
    }

    const afkState = getAfkState(ctx);
    if (afkState.afkActive) {
      log.info("trust_guard_block_afk", {
        toolName,
        kind: blockedAction.kind,
        taintSources,
      });
      options.onDecision?.({
        toolName,
        action: blockedAction,
        decision: "block_afk",
        fingerprint,
      });
      return {
        block: true,
        reason: `${primaryBlocked.decision.reason}\n\n${buildAfkDeferredApprovalNote(afkState)}`,
      };
    }

    const promptTitle = buildTrustGuardPrompt({
      action: blockedAction,
      additionalUnauthorizedActions: unauthorizedActions.slice(1).map((u) => u.action),
      taintSources,
      fingerprint,
    });
    let choice: string | undefined;
    try {
      choice = await (ctx.ui.select as any)(
        promptTitle,
        [TRUST_GUARD_DENY, TRUST_GUARD_APPROVE_ONCE],
        { blockedKind: "permission" },
      );
    } catch (err: any) {
      log.warn("trust_guard_prompt_failed", {
        toolName,
        kind: blockedAction.kind,
        error: err?.message ? sanitizePromptText(String(err.message), 120) : "unknown",
      });
      return {
        block: true,
        reason: primaryBlocked.decision.reason,
      };
    }

    if (choice === TRUST_GUARD_APPROVE_ONCE) {
      log.info("trust_guard_allow_user_confirmed_once", {
        toolName,
        kind: blockedAction.kind,
        taintSources,
        fingerprintPrefix: fingerprint.slice(0, 12),
      });
      options.onDecision?.({
        toolName,
        action: blockedAction,
        decision: "allow_once",
        fingerprint,
      });
      return undefined;
    }

    log.info("trust_guard_block_user_denied", {
      toolName,
      kind: blockedAction.kind,
      taintSources,
    });
    options.onDecision?.({
      toolName,
      action: blockedAction,
      decision: "block_denied",
      fingerprint,
    });
    return {
      block: true,
      reason: formatBlockReason(
        blockedAction,
        "denied by user confirmation after untrusted tool output",
        taintSources,
      ),
    };
  });

  return {
    grantOnce: (toolName: string, args: unknown) => {
      const fp = buildActionFingerprint(toolName, args);
      state.oneShotGrants.add(fp);
      return fp;
    },
    getStateSnapshot: () => ({
      userMessages: [...state.userMessages],
      turnTaintedByUntrustedTool: state.turnTaintedByUntrustedTool,
      taintSources: [...state.taintSources].sort(),
    }),
  };
}
