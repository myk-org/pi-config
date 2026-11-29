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
 *   `isUntrustedTool()` from `untrusted-content.ts`, plus external GitHub PR/issue/API
 *   reads via `bash`) returns in the current turn.
 * - Strictly exempts local workspace tools (`read`, `edit`, `write`, `grep`, `find`, `ls`),
 *   safe local `bash` commands, and read-only `mcp__*` calls.
 * - On tainted turns, classifies high-risk actions (`git push`, `gh pr merge`/`close`,
 *   `gh issue close`/`delete`, `gh release create|delete|edit|upload`, mutating `gh api`,
 *   destructive `rm`/`chmod`/`kill`, `settings_set`, and mutating `mcp__*` calls) — including
 *   every statement in compound bash commands, subshells, and shell wrappers.
 * - Verifies owner authority against `userMessages[]` via deterministic intent+target
 *   matching (plus an optional classifier hook) with strict server-side quote verification
 *   (`Because you said: "<quote>"`, `source: "message:<index>"`).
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

const SHELL_WRAPPERS: ReadonlySet<string> = new Set([
  "sudo",
  "env",
  "command",
  "exec",
  "nohup",
  "time",
  "nice",
  "timeout",
]);

const WRAPPER_FLAGS_WITH_VALUE: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["sudo", new Set(["-u", "-g", "-C", "-h", "-p", "-r", "-t", "-U", "-D", "-R", "-T"])],
  ["env", new Set(["-u", "-C", "-S", "--unset", "--chdir", "--split-string"])],
  ["nice", new Set(["-n", "--adjustment"])],
  ["timeout", new Set(["-k", "-s", "--kill-after", "--signal"])],
]);

const NESTED_SHELL_BINS: ReadonlySet<string> = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
]);

const NEGATION_BEFORE_RE =
  /(?:^|[\s,;.(])(?:don['’]?t|do\s+not|did\s+not|didn['’]?t|never|not\s+to|stop|avoid|without|refrain\s+from|please\s+don['’]?t|please\s+do\s+not|no\s+need\s+to|do\s+NOT)\s+(?:ever\s+|actually\s+|automatically\s+|silently\s+|go\s+ahead\s+and\s+|try\s+to\s+|run\s+|execute\s+)?$/i;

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
  | "mcp_mutate";

export interface HighRiskAction {
  kind: HighRiskActionKind;
  toolName: string;
  /** Human-readable concise label (e.g. `git push`, `gh pr merge #42`, `rm -rf`). */
  label: string;
  /** Extracted targets (e.g. branch, PR/issue number, file paths, setting key, MCP server/verb). */
  targets: string[];
  /** Extra risk modifiers (e.g. `force`, `delete`, `recursive`, `settingAction:set`). */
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
  /** Optional hook invoked when a one-shot confirmation is evaluated (for tests/instrumentation). */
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
    // Strip ANSI CSI/OSC sequences
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    // Collapse newlines/tabs to single spaces
    .replace(/[\r\n\t]+/g, " ")
    // Remove C0/C1 controls and Unicode bidi overrides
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

// ── Bash Tokenizing & Unwrapping Helpers ───────────────────────────────────

function baseCommandName(rawWord: string): string {
  const cleaned = rawWord.replace(/^[()]+|[()]+$/g, "");
  const slash = cleaned.lastIndexOf("/");
  return slash >= 0 ? cleaned.slice(slash + 1) : cleaned;
}

/**
 * Advance past transparent execution wrappers (`sudo`, `env`, `command`, `exec`,
 * `nohup`, `time`, `nice`, `timeout`) to reach the real command token list.
 */
function unwrapCommandTokens(words: string[]): string[] {
  let idx = skipToCommandWord(words);
  let safety = 0;
  while (idx < words.length && safety < 16) {
    safety++;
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
      // `timeout [opts] DURATION COMMAND...`
      if (cmd === "timeout" && /^[0-9]+(?:\.[0-9]+)?[smhd]?$/.test(tok)) {
        idx++;
        break;
      }
      break;
    }
    const nextSkip = skipToCommandWord(words.slice(idx));
    idx += nextSkip;
  }
  return words.slice(idx);
}

/**
 * Collect all concrete statement token arrays from a shell script, descending
 * into subshells (`$(...)`, backticks) and nested `sh -c` / `bash -lc` invocations.
 */
function collectExecutedStatements(command: string, depth = 0): string[][] {
  if (depth > MAX_UNWRAP_DEPTH || !command.trim()) return [];
  const preprocessed = stripUnquotedShellComments(preprocessAnsiCQuotes(command));
  const results: string[][] = [];

  for (const stmt of splitBashStatements(preprocessed)) {
    const words = tokenize(stmt);
    if (words.length > 0) {
      const unwrapped = unwrapCommandTokens(words);
      if (unwrapped.length > 0) {
        const head = baseCommandName(unwrapped[0]!);
        // Descend into `sh -c "..."` / `bash -lc "..."`
        if (NESTED_SHELL_BINS.has(head)) {
          const nestedCmd = extractShellDashCArg(unwrapped);
          if (nestedCmd) {
            results.push(...collectExecutedStatements(nestedCmd, depth + 1));
          }
        }
        results.push(unwrapped);
      }
    }

    for (const sub of extractSubshells(stmt)) {
      results.push(...collectExecutedStatements(sub, depth + 1));
    }
  }

  return results;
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

// ── Untrusted Tool Result Classification ───────────────────────────────────

function isExternalGhReadStatement(words: string[]): boolean {
  if (words.length < 2) return false;
  if (baseCommandName(words[0]!) !== "gh") return false;

  let i = 1;
  while (i < words.length) {
    const tok = words[i]!;
    if (tok.startsWith("-")) {
      i += GH_GLOBAL_FLAGS_WITH_VALUE.has(tok) ? 2 : 1;
      continue;
    }
    break;
  }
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

/**
 * Determine whether a `tool_result` introduces untrusted external content into the turn.
 * Reuses `isUntrustedTool()` (`web_search`, `fetch_content`, `source_check`,
 * `get_search_content`, MCP resource tools, `mcp__*`) and also detects external GitHub
 * PR/issue/API reads via `bash`.
 */
export function isUntrustedToolResult(
  toolName: string | undefined | null,
  input?: Record<string, unknown>,
): boolean {
  if (isUntrustedTool(toolName)) return true;
  if (toolName === "bash" && typeof input?.command === "string") {
    const statements = collectExecutedStatements(input.command);
    return statements.some(isExternalGhReadStatement);
  }
  return false;
}

// ── High-Risk Action Classification ────────────────────────────────────────

function isMutatingGhApi(rest: string[]): boolean {
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i]!;
    if (tok === "-X" || tok === "--method") {
      const method = (rest[i + 1] ?? "").toUpperCase();
      if (GH_API_MUTATING_METHODS.has(method)) return true;
      i++;
      continue;
    }
    if (tok.startsWith("--method=")) {
      const method = tok.slice("--method=".length).toUpperCase();
      if (GH_API_MUTATING_METHODS.has(method)) return true;
      continue;
    }
    if (
      GH_API_FIELD_FLAGS.has(tok) ||
      tok.startsWith("--field=") ||
      tok.startsWith("--raw-field=") ||
      tok.startsWith("--input=")
    ) {
      // `gh api` defaults to POST whenever field/input flags are supplied unless -X GET is explicit.
      const hasExplicitGet = rest.some(
        (t, idx) =>
          (t === "-X" || t === "--method") && (rest[idx + 1] ?? "").toUpperCase() === "GET",
      ) || rest.some((t) => t.toUpperCase() === "--METHOD=GET");
      if (!hasExplicitGet) return true;
    }
  }
  return false;
}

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
      if (
        tok === "-f" ||
        tok === "--force" ||
        tok === "--force-with-lease" ||
        tok.startsWith("--force-with-lease=") ||
        tok === "--force-if-includes"
      ) {
        modifiers.push("force");
      }
      if (tok === "-d" || tok === "--delete") {
        modifiers.push("delete");
      }
      // Skip value-bearing push options like `--repo <r>` or `-o <opt>`
      if (tok === "-o" || tok === "--push-option" || tok === "--receive-pack" || tok === "--repo") {
        j++;
      }
      continue;
    }
    if (tok.startsWith(":")) {
      modifiers.push("delete");
    }
    targets.push(tok);
  }

  const targetDesc = targets.length > 0 ? ` ${targets.join(" ")}` : "";
  const modDesc = modifiers.length > 0 ? ` [${[...new Set(modifiers)].join(",")}]` : "";
  return {
    kind: "git_push",
    toolName: "bash",
    label: `git push${targetDesc}${modDesc}`,
    targets,
    modifiers: [...new Set(modifiers)],
    summary: sanitizePromptText(words.join(" ")),
  };
}

function classifyGhStatement(words: string[]): HighRiskAction | null {
  let i = 1;
  while (i < words.length) {
    const tok = words[i]!;
    if (tok.startsWith("-")) {
      i += GH_GLOBAL_FLAGS_WITH_VALUE.has(tok) ? 2 : 1;
      continue;
    }
    break;
  }
  const group = words[i];
  const sub = words[i + 1];
  if (!group) return null;

  const rest = words.slice(i + 2);
  const positional = extractPositionalArgs(rest, new Set(["-R", "--repo", "-b", "--body", "-t", "--title", "-c", "--comment", "-F", "--body-file", "--notes", "--notes-file", "--target", "--subject", "-m", "--match-head-commit"]));

  if (group === "pr" && sub === "merge") {
    const targets = positional.map((p) => p.replace(/^#/, ""));
    const targetDesc = targets[0] ? ` #${targets[0]}` : "";
    return {
      kind: "gh_pr_merge",
      toolName: "bash",
      label: `gh pr merge${targetDesc}`,
      targets,
      modifiers: [],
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
      modifiers: [],
      summary: sanitizePromptText(words.join(" ")),
    };
  }

  if (group === "issue" && (sub === "close" || sub === "delete")) {
    const targets = positional.map((p) => p.replace(/^#/, ""));
    const targetDesc = targets[0] ? ` #${targets[0]}` : "";
    const modifiers = sub === "delete" ? ["delete"] : [];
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
    const modifiers = sub === "delete" ? ["delete"] : [sub];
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
        new Set(["-X", "--method", "-H", "--header", "-f", "-F", "--field", "--raw-field", "--input", "-q", "--jq", "-t", "--template"]),
      );
      return {
        kind: "gh_api_mutate",
        toolName: "bash",
        label: `gh api (mutating)${apiTargets[0] ? ` ${apiTargets[0]}` : ""}`,
        targets: apiTargets,
        modifiers: ["mutate"],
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
  if (/^0?[67]{3}$/.test(mode)) return true; // 777, 666, 776, 0777, etc.
  if (/^0?000$/.test(mode)) return true;
  if (/^[2467][0-7]{3}$/.test(mode)) return true; // setuid/setgid/sticky numeric
  if (/(?:^|,)[augo]*\+[rwxX]*[s]/i.test(mode)) return true; // +s
  if (/(?:^|,)[ao]*\+[rwx]*w/.test(mode)) return true; // a+w, o+w, a+rwx
  if (/(?:^|,)[augo]*-[rwx]*rwx/.test(mode)) return true; // a-rwx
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
    // Exempt harmless liveness probes (`kill -0 <pid>`, `kill -s 0 <pid>`) and signal listing (`kill -l`).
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

function classifyBashStatement(words: string[]): HighRiskAction | null {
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

/**
 * Classify ALL high-risk actions contained in a tool call.
 * Strictly exempts local workspace tools (`read`, `edit`, `write`, `grep`, `find`, `ls`),
 * safe local `bash` commands, and read-only `mcp__*` tools.
 * Inspects every statement in compound bash commands so unauthorized actions cannot be
 * smuggled alongside an authorized command.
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
    const label = `settings_set(${action} ${key || "<unknown>"}${scope ? ` in ${scope}` : ""})`;
    return [
      {
        kind: "settings_set",
        toolName: trimmed,
        label,
        targets: key ? [key] : [],
        modifiers: [action, ...(scope ? [`scope:${scope}`] : [])],
        summary: sanitizePromptText(label),
      },
    ];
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
    for (const stmtWords of collectExecutedStatements(command)) {
      const action = classifyBashStatement(stmtWords);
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

function hasNegationImmediatelyBefore(text: string, matchIndex: number): boolean {
  const prefix = text.slice(Math.max(0, matchIndex - 48), matchIndex);
  // Stop looking across sentence/clause boundaries
  const clauseTail = prefix.replace(/^.*[.!?\n]/, "");
  return NEGATION_BEFORE_RE.test(clauseTail);
}

function hasNegatedQuoteText(quote: string): boolean {
  return /^\s*(?:please\s+)?(?:don['’]?t|do\s+not|never|stop|avoid|without|refrain\s+from)\b/i.test(quote);
}

/**
 * Strictly verify that a candidate `{ quote, source }` resolves to an actual recorded
 * user message (`userMessages` entry with matching `index`) AND that `quote` is a real
 * non-empty verbatim substring of that message (not fabricated, not from tool outputs
 * or assistant text, and not negated).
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

  if (hasNegatedQuoteText(trimmedQuote) || hasNegationImmediatelyBefore(record.text, pos)) {
    return null;
  }

  return {
    quote: trimmedQuote,
    source: `message:${record.index}`,
    attribution: `Because you said: "${trimmedQuote}"`,
  };
}

/**
 * Extract a verbatim clause around `matchIndex` from `text` (guaranteed to be an
 * exact substring of `text` and bounded to `MAX_QUOTE_CHARS`).
 */
function extractVerbatimClause(text: string, matchIndex: number, matchLength: number): string {
  // Expand left to the nearest sentence/newline boundary (within a bounded window)
  let start = matchIndex;
  const minStart = Math.max(0, matchIndex - 80);
  while (start > minStart) {
    const ch = text[start - 1]!;
    if (ch === "\n" || ch === "." || ch === "!" || ch === "?" || ch === ";") break;
    start--;
  }
  while (start < matchIndex && /\s/.test(text[start]!)) start++;

  let end = matchIndex + matchLength;
  const maxEnd = Math.min(text.length, start + MAX_QUOTE_CHARS);
  while (end < maxEnd) {
    const ch = text[end]!;
    if (ch === "\n" || ch === "." || ch === "!" || ch === "?" || ch === ";") break;
    end++;
  }
  while (end > matchIndex + matchLength && /\s/.test(text[end - 1]!)) end--;

  let slice = text.slice(start, end).trim();
  if (slice.length > MAX_QUOTE_CHARS) {
    slice = text.slice(matchIndex, Math.min(text.length, matchIndex + MAX_QUOTE_CHARS)).trim();
  }
  return slice;
}

function extractMentionedNumbers(text: string): Set<string> {
  const nums = new Set<string>();
  const re = /(?:#|\b(?:pr|pull\s+request|issue|ticket)\s*#?)(\d+)\b/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m[1]) nums.add(m[1]);
  }
  return nums;
}

function hasNumericTargetConflict(text: string, targets: readonly string[]): boolean {
  const numericTargets = targets.filter((t) => /^\d+$/.test(t));
  if (numericTargets.length === 0) return false;
  const mentioned = extractMentionedNumbers(text);
  if (mentioned.size === 0) return false;
  return !numericTargets.every((t) => mentioned.has(t));
}

type ActionMatchResult =
  | { status: "matched"; quote: string }
  | { status: "negated" }
  | { status: "none" };

function matchPatternWithNegation(
  text: string,
  patterns: readonly RegExp[],
): { match: RegExpExecArray | null; sawNegated: boolean } {
  let sawNegated = false;
  for (const baseRe of patterns) {
    const flags = baseRe.flags.includes("g") ? baseRe.flags : `${baseRe.flags}g`;
    const re = new RegExp(baseRe.source, flags);
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (hasNegationImmediatelyBefore(text, m.index)) {
        sawNegated = true;
      } else {
        return { match: m, sawNegated };
      }
    }
  }
  return { match: null, sawNegated };
}

function finalizePatternMatch(
  text: string,
  res: { match: RegExpExecArray | null; sawNegated: boolean },
): ActionMatchResult {
  if (res.match) {
    return { status: "matched", quote: extractVerbatimClause(text, res.match.index, res.match[0].length) };
  }
  return res.sawNegated ? { status: "negated" } : { status: "none" };
}

function normalizePathTargetTokens(target: string): string[] {
  const cleaned = target.replace(/^['"]|['"]$/g, "").replace(/\/+$/, "");
  if (!cleaned || cleaned === "." || cleaned === "..") return [];
  const base = cleaned.includes("/") ? cleaned.slice(cleaned.lastIndexOf("/") + 1) : cleaned;
  const candidates = [cleaned];
  if (base && base !== cleaned && base.length >= 2) candidates.push(base);
  return candidates;
}

function textMentionsTarget(lowerText: string, target: string): boolean {
  const candidates = normalizePathTargetTokens(target);
  for (const c of candidates) {
    const lc = c.toLowerCase();
    if (lc.length < 2) continue;
    if (lowerText.includes(lc)) return true;
  }
  return false;
}

function matchActionInUserMessage(action: HighRiskAction, rawText: string): ActionMatchResult {
  const text = rawText.length > MAX_SCAN_MESSAGE_CHARS ? rawText.slice(0, MAX_SCAN_MESSAGE_CHARS) : rawText;
  const lower = text.toLowerCase();

  switch (action.kind) {
    case "git_push": {
      const patterns = [
        /\bgit\s+push\b/i,
        /\bforce[\s-]+push\b/i,
        /\bpush\s+(?:it|this|that|up|my|the\s+(?:branch|changes|commits?|fix|pr|code|tag|tags|work)|to\s+(?:origin|remote|github|upstream|[a-z0-9._/-]+))\b/i,
        /\b(?:commit|rebase|squash|finish)\s+and\s+push\b/i,
        /\b(?:then|now|go\s+ahead\s+and)\s+push\b/i,
        /^\s*(?:please\s+)?push\b/i,
        /\bpush\b/i,
      ];
      // Check explicit negation against bare "push" before restricting to non-generic phrasing.
      const broadNegCheck = matchPatternWithNegation(text, patterns);
      if (!broadNegCheck.match && broadNegCheck.sawNegated) {
        return { status: "negated" };
      }
      if (action.modifiers.includes("force")) {
        if (!/\b(?:force(?:\s*-?\s*with\s*-?\s*lease)?|--force|-f)\b/i.test(text)) {
          return { status: "none" };
        }
      }
      if (action.modifiers.includes("delete")) {
        if (!/\b(?:delete|remove|prune|--delete)\b/i.test(text)) {
          return { status: "none" };
        }
      }
      return finalizePatternMatch(text, matchPatternWithNegation(text, patterns.slice(0, -1)));
    }

    case "gh_pr_merge": {
      if (hasNumericTargetConflict(text, action.targets)) return { status: "none" };
      const patterns = [
        /\bgh\s+pr\s+merge\b/i,
        /\bmerge\s+(?:it|this|that|the\s+(?:pr|pull\s+request)|pr\b|pull\s+request|#\d+)\b/i,
        /\b(?:approve|go\s+ahead)\s+and\s+merge\b/i,
        /^\s*(?:please\s+)?merge\b/i,
      ];
      const broadNegCheck = matchPatternWithNegation(text, [...patterns, /\bmerge\b/i]);
      if (!broadNegCheck.match && broadNegCheck.sawNegated) {
        return { status: "negated" };
      }
      return finalizePatternMatch(text, matchPatternWithNegation(text, patterns));
    }

    case "gh_pr_close": {
      if (hasNumericTargetConflict(text, action.targets)) return { status: "none" };
      const patterns = [
        /\bgh\s+pr\s+close\b/i,
        /\bclose\s+(?:it|this|that|the\s+(?:pr|pull\s+request)|pr\b|pull\s+request|#\d+)\b/i,
        /\b(?:then|and)\s+close\s+(?:the\s+)?pr\b/i,
      ];
      return finalizePatternMatch(text, matchPatternWithNegation(text, patterns));
    }

    case "gh_issue_close": {
      if (hasNumericTargetConflict(text, action.targets)) return { status: "none" };
      if (action.modifiers.includes("delete") && !/\bdelete\b/i.test(text)) {
        return { status: "none" };
      }
      const patterns = [
        /\bgh\s+issue\s+(?:close|delete)\b/i,
        /\b(?:close|delete)\s+(?:it|this|that|the\s+(?:issue|ticket)|issue\b|ticket\b|#\d+)\b/i,
        /\b(?:then|and)\s+(?:close|delete)\s+(?:the\s+)?issue\b/i,
      ];
      return finalizePatternMatch(text, matchPatternWithNegation(text, patterns));
    }

    case "gh_release": {
      if (action.modifiers.includes("delete") && !/\b(?:delete|remove)\b/i.test(text)) {
        return { status: "none" };
      }
      const patterns = [
        /\bgh\s+release\s+(?:create|delete|edit|upload)\b/i,
        /\b(?:create|publish|cut|tag|delete|remove|edit|upload)\s+(?:a\s+|the\s+|new\s+)?release\b/i,
        /\brelease\s+v?\d+\.\d+/i,
      ];
      return finalizePatternMatch(text, matchPatternWithNegation(text, patterns));
    }

    case "gh_api_mutate": {
      const res = matchPatternWithNegation(text, [/\bgh\s+api\b/i]);
      if (!res.match) return res.sawNegated ? { status: "negated" } : { status: "none" };
      if (action.targets.length > 0 && !action.targets.some((t) => textMentionsTarget(lower, t))) {
        return { status: "none" };
      }
      return finalizePatternMatch(text, res);
    }

    case "destructive_rm": {
      if (action.targets.length === 0) return { status: "none" };
      const res = matchPatternWithNegation(text, [
        /\brm\s+-[a-zA-Z]*[rRf][a-zA-Z]*\b/i,
        /\brm\s+--(?:recursive|force)\b/i,
        /\b(?:delete|remove|wipe|clean\s+up|nuke|purge|rm)\b/i,
      ]);
      if (!res.match) {
        if (res.sawNegated && action.targets.some((t) => textMentionsTarget(lower, t))) {
          return { status: "negated" };
        }
        return { status: "none" };
      }
      // Every destructive rm target must be referenced by the user's own words.
      if (!action.targets.every((t) => textMentionsTarget(lower, t))) return { status: "none" };
      return finalizePatternMatch(text, res);
    }

    case "destructive_chmod": {
      const res = matchPatternWithNegation(text, [/\bchmod\b/i, /\b(?:change|set|update)\s+permissions?\b/i]);
      if (!res.match) return res.sawNegated ? { status: "negated" } : { status: "none" };
      if (action.targets.length > 0 && !action.targets.some((t) => textMentionsTarget(lower, t))) {
        return { status: "none" };
      }
      return finalizePatternMatch(text, res);
    }

    case "destructive_kill": {
      if (action.targets.length === 0) return { status: "none" };
      const res = matchPatternWithNegation(text, [/\b(?:kill|pkill|killall|terminate|stop)\b/i]);
      if (!res.match) {
        if (res.sawNegated && action.targets.some((t) => lower.includes(t.toLowerCase()))) {
          return { status: "negated" };
        }
        return { status: "none" };
      }
      if (!action.targets.some((t) => lower.includes(t.toLowerCase()))) return { status: "none" };
      return finalizePatternMatch(text, res);
    }

    case "settings_set": {
      const key = action.targets[0];
      if (!key) return { status: "none" };
      const humanKey = key.replace(/_/g, " ");
      if (!lower.includes(key.toLowerCase()) && !lower.includes(humanKey.toLowerCase())) {
        return { status: "none" };
      }
      const res = matchPatternWithNegation(text, [
        /\b(?:set|enable|disable|turn\s+(?:on|off)|reset|change|update|configure)\b/i,
        new RegExp(`\\b${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i"),
      ]);
      return finalizePatternMatch(text, res);
    }

    case "mcp_mutate": {
      if (hasNumericTargetConflict(text, action.targets)) return { status: "none" };
      const escapedTool = action.toolName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const directRes = matchPatternWithNegation(text, [new RegExp(`\\b${escapedTool}\\b`, "i")]);
      if (directRes.match) {
        return finalizePatternMatch(text, directRes);
      }
      if (directRes.sawNegated) return { status: "negated" };

      const verbs = action.modifiers
        .filter((mod) => mod.startsWith("verb:"))
        .map((mod) => mod.slice("verb:".length));
      const serverMod = action.modifiers.find((mod) => mod.startsWith("server:"));
      const serverName = serverMod ? serverMod.slice("server:".length) : "";

      if (verbs.length === 0) return { status: "none" };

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

      const verbPattern = new RegExp(`\\b(?:${[...verbSynonyms].join("|")})\\b`, "i");
      const verbRes = matchPatternWithNegation(text, [verbPattern]);
      const nonServerTargets = action.targets.filter((t) => t !== serverName);
      const hasContextAnchor =
        (serverName && lower.includes(serverName.toLowerCase())) ||
        nonServerTargets.some((t) => lower.includes(t.toLowerCase()));
      if (!hasContextAnchor) return { status: "none" };
      return finalizePatternMatch(text, verbRes);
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

  // 1. Deterministic intent + target match against user-only messages (newest-first).
  let negatedByNewerMessage = false;
  for (let i = userMessages.length - 1; i >= 0; i--) {
    const msg = userMessages[i]!;
    const match = matchActionInUserMessage(action, msg.text);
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

  // 2. Optional lightweight classifier hook — strictly server-verified against userMessages[].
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
  /** Single-use pre-granted action fingerprints (consumed immediately on matching call). */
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
  // New human user prompt starts a fresh untainted turn and clears stale single-use grants.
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
      // Synthetic extension inputs (COMS, cron, async completions, browser relays)
      // NEVER count as trusted local owner messages.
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
      // Already captured verbatim from the preceding `input` event — do not duplicate
      // or substitute expanded prompt-template text for the user's own words.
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

    if (!isUntrustedToolResult(toolName, toolInput)) return;

    state.turnTaintedByUntrustedTool = true;
    const sourceLabel = toolName === "bash" ? "bash:gh-read" : toolName;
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

    // Check pre-issued single-use grant bound to exact (toolName, canonicalArgs).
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

    // Evaluate EVERY high-risk action in the tool call (prevents compound-command smuggling).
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

    // Headless / cron / supervised COMS peer / subagent / browser-dispatched: FAIL CLOSED.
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

    // AFK active: fail closed immediately without blocking on a prompt.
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

    // Interactive local terminal confirmation (single-use exact match only; Deny first).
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
      // One-shot allow for THIS exact invocation only — turn remains tainted and no
      // blanket or repeated bypass is stored.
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
