/**
 * Parent-child security confirmation bridge for subagents (#1879, #1891).
 *
 * Bridges blocking security confirmation prompts (`select` / `notify`) from
 * sync and async subagent child processes (`PI_SUBAGENT_CHILD=1`) back to an
 * interactive parent TUI 100% over `pi-ws-server` (`confirm.*` RPC) guarded by
 * per-spawn 32-byte constant-time-verified tokens — zero local `.sock` files.
 *
 * Security invariants:
 * - Tokens are issued ONLY by an interactive parent TUI (`hasInteractiveTui(ctx)`),
 *   never for fireAndForget/cron/dream/retro workers, and scrubbed from nested children.
 * - Parent re-checks `hasInteractiveTui(parentCtx)` and `getAfkState(parentCtx)` live
 *   for every prompt and serializes concurrent subagent dialogs via a FIFO queue.
 * - Child always fails closed (`undefined`) on missing/non-WS env, error, timeout,
 *   disconnect, `unauthorized`, `no_ui`, or `afk`.
 */

import * as crypto from "node:crypto";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { hasInteractiveTui } from "../shared/live-ctx.js";
import { createLogger } from "../shared/logger.js";
import {
  DEFAULT_BRIDGE_SESSION_KEY,
  publishedWsHubClient,
  registerWsHubRpcHandler,
  resolveBridgeSessionKey,
} from "../shared/session-bridge.js";
import { createBridgedUi, type BridgedUi } from "../shared/ui-bridge.js";
import {
  createWsHubClient,
  resolveWsHubConnection,
  type WsHubClient,
  type WsHubRpcHandler,
} from "../shared/ws-hub-client.js";
import { buildAfkDeferredApprovalNote, getAfkState } from "./afk-state.js";
import {
  addDangerousAllowlistEntry,
  normalizeDangerousStatement,
  type BashPolicyUi,
  type PersistAllowlistOptionTarget,
  type SelectCallOptions,
  type SelectPersistAllowlist,
  type SelectPersistResult,
} from "./bash-policy.js";
import {
  addOutsideCwdAllowlistEntry,
  CWD_CHOICE_ALWAYS_ALLOW_DIR,
  CWD_CHOICE_ALWAYS_ALLOW_PATH,
  CWD_CHOICE_ALWAYS_ALLOW_SYMLINK,
} from "./cwd-boundary.js";
import { ALLOWLIST_SETTING_KEYS, type AllowlistSettingKey } from "./settings-authority.js";
import { CONFIRM_BRIDGE_URL_ENV, CONFIRM_BRIDGE_TOKEN_ENV } from "./subagent-child-spec.js";

const log = createLogger("subagent_confirm_bridge");

export { CONFIRM_BRIDGE_URL_ENV, CONFIRM_BRIDGE_TOKEN_ENV };
export type { PersistAllowlistOptionTarget, SelectPersistAllowlist, SelectPersistResult };

const MAX_TITLE_CHARS = 4096;
const MAX_OPTIONS_COUNT = 16;
const MAX_OPTION_CHARS = 256;
const DEFAULT_SELECT_TIMEOUT_MS = 300_000;
const DEFAULT_NOTIFY_TIMEOUT_MS = 5_000;
const INITIAL_AUTH_RETRY_DELAY_MS = 100;
const INITIAL_AUTH_RETRY_WINDOW_MS = 2_000;

export interface SubagentConfirmTokenInput {
  agentName: string;
  mode: "sync" | "async";
  cwd: string;
  abortSignal?: AbortSignal;
}

export interface IssuedConfirmBridgeToken {
  env: {
    [CONFIRM_BRIDGE_URL_ENV]: string;
    [CONFIRM_BRIDGE_TOKEN_ENV]: string;
  };
  /** Resolves once `confirm.issue_token` registration on `pi-ws-server` has settled (never rejects). */
  tokenReady?: Promise<void>;
  revoke: () => void;
}

export interface SubagentConfirmBridgeServerOptions {
  /** Returns the parent's current live ExtensionContext (or null if stale/unavailable). */
  getLiveCtx: () => any | null;
  /** Optional shared BridgedUi instance (defaults to `createBridgedUi(pi)`). */
  bridgedUi?: BridgedUi;
  /** Optional parent process environment override for `hasInteractiveTui` / `resolveWsHubConnection`. */
  parentEnv?: NodeJS.ProcessEnv;
  /** Optional explicit connected `WsHubClient` (defaults to the session-bridge peer client). */
  wsClient?: WsHubClient;
  /** Optional explicit `pi-ws-server` `/ws/client` URL for children (defaults to `resolveWsHubConnection`). */
  wsClientUrl?: string;
  /** Optional session bridge key override. */
  sessionKey?: string;
}

export interface SubagentConfirmBridgeServer {
  issueToken(input: SubagentConfirmTokenInput): IssuedConfirmBridgeToken;
  /** Resolves once any pending `confirm.issue_token` / `confirm.revoke_token` RPCs settle. */
  whenReady(): Promise<void>;
  /** Detach handlers, abort active prompts, and revoke all issued tokens. */
  close(): void;
}

export interface ParentConfirmBridgeUiOptions {
  /** Environment override (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /**
   * Delete bridge credentials from `env` after capturing them in closure memory.
   * Defaults to `true` when reading `process.env`, and `false` for explicit test env objects.
   */
  consumeEnv?: boolean;
  /** Invoked when the parent denies a prompt because parent AFK mode is active. */
  onAfkNote?: (note: string) => void;
  /** Timeout for interactive `select` round-trip in ms (default 300_000). */
  selectTimeoutMs?: number;
  /** Timeout for `notify` round-trip in ms (default 5_000). */
  notifyTimeoutMs?: number;
  /** Optional bearer token when forwarding confirmations over `pi-ws-server` (`ws://` / `wss://`). */
  wsHubToken?: string;
}

export interface ParentConfirmBridgeSelectOptions extends SelectCallOptions {
  onAfkNote?: (note: string) => void;
}

export interface ParentConfirmBridgeUi extends BashPolicyUi {
  select(
    title: string,
    options: string[],
    callOpts?: ParentConfirmBridgeSelectOptions,
  ): Promise<string | undefined>;
}

export type BridgeResponse =
  | { ok: true; value?: string | null; persisted?: SelectPersistResult }
  | { ok: false; error: string; afkNote?: string };

interface PromptHandlerState {
  isDisposed: () => boolean;
  activePrompts: Set<{ tokenId?: string; ac: AbortController }>;
  resolveTokenCwd?: (tokenId: string | undefined, fallbackCwd: string) => string;
}

/** Strip ASCII control chars (preserving `\n` when allowed). */
function stripBridgeControlChars(raw: string, allowNewline: boolean): string {
  const normalized = allowNewline ? raw.replace(/\r\n/g, "\n") : raw;
  return allowNewline
    ? normalized.replace(/[\x00-\x09\x0b-\x1f\x7f]/g, "")
    : normalized.replace(/[\x00-\x1f\x7f]/g, "");
}

/** Strip ASCII control chars (preserving `\n` when allowed) and cap string length (for non-interactive notices). */
function sanitizeBridgeText(raw: string, maxChars: number, allowNewline: boolean): string {
  return stripBridgeControlChars(raw, allowNewline).slice(0, maxChars);
}

function isWsHubConfirmUrl(raw: string): boolean {
  return /^wss?:\/\//i.test(raw);
}

function isPlainRecord(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw) && typeof raw === "object" && !Array.isArray(raw);
}

const DANGEROUS_PROJECT_SINGLE_PREFIX = "Always allow (this project): ";
const DANGEROUS_GLOBAL_SINGLE_PREFIX = "Always allow (everywhere): ";
const DANGEROUS_PROJECT_SINGLE_EXACT = "Always allow (this project)";
const DANGEROUS_GLOBAL_SINGLE_EXACT = "Always allow (everywhere)";
const DANGEROUS_PROJECT_BATCH_EXACT = "Always allow all of the above (this project)";
const DANGEROUS_GLOBAL_BATCH_EXACT = "Always allow all of the above (everywhere)";

interface ParsedPermanentOptionLabel {
  expectedScope?: "project" | "global";
  batchOnly: boolean;
  /** Displayed statement label suffix (when option is `Always allow (...): <label>`). */
  displayedCommandLabel?: string;
  /** For `outside_cwd_allowlist`, whether `path.dirname(target)` is permitted (Directory option only). */
  allowParentDir: boolean;
}

/**
 * Validate that a mapped option label explicitly promises permanent allowlist
 * persistence for `key` and return its required scope and matching rules.
 * Rejects run-once, session-only, deny, and unrecognized labels fail-closed.
 */
function parsePermanentApprovalOptionLabel(
  key: AllowlistSettingKey,
  optLabel: string,
): ParsedPermanentOptionLabel | null {
  if (key === "dangerous_command_allowlist") {
    if (optLabel === DANGEROUS_PROJECT_SINGLE_EXACT) {
      return { expectedScope: "project", batchOnly: false, allowParentDir: false };
    }
    if (optLabel === DANGEROUS_GLOBAL_SINGLE_EXACT) {
      return { expectedScope: "global", batchOnly: false, allowParentDir: false };
    }
    if (optLabel.startsWith(DANGEROUS_PROJECT_SINGLE_PREFIX)) {
      const suffix = optLabel.slice(DANGEROUS_PROJECT_SINGLE_PREFIX.length);
      if (!suffix.trim()) return null;
      return { expectedScope: "project", batchOnly: false, displayedCommandLabel: suffix, allowParentDir: false };
    }
    if (optLabel.startsWith(DANGEROUS_GLOBAL_SINGLE_PREFIX)) {
      const suffix = optLabel.slice(DANGEROUS_GLOBAL_SINGLE_PREFIX.length);
      if (!suffix.trim()) return null;
      return { expectedScope: "global", batchOnly: false, displayedCommandLabel: suffix, allowParentDir: false };
    }
    if (optLabel === DANGEROUS_PROJECT_BATCH_EXACT) {
      return { expectedScope: "project", batchOnly: true, allowParentDir: false };
    }
    if (optLabel === DANGEROUS_GLOBAL_BATCH_EXACT) {
      return { expectedScope: "global", batchOnly: true, allowParentDir: false };
    }
    return null;
  }

  if (key === "outside_cwd_allowlist") {
    if (optLabel === CWD_CHOICE_ALWAYS_ALLOW_PATH) {
      return { batchOnly: false, allowParentDir: false };
    }
    if (optLabel === CWD_CHOICE_ALWAYS_ALLOW_DIR) {
      return { batchOnly: false, allowParentDir: true };
    }
    return null;
  }

  if (key === "outside_symlinks_cwd_allowlist") {
    if (optLabel === CWD_CHOICE_ALWAYS_ALLOW_SYMLINK) {
      return { batchOnly: false, allowParentDir: false };
    }
    return null;
  }

  return null;
}

/** Extract shell code blocks fenced with ```` ```sh ```` from a prompt title. */
function extractFencedShellBlocks(rawTitle: string): string[] {
  const blocks: string[] = [];
  const lines = rawTitle.split("\n");
  let openFence: string | null = null;
  let buf: string[] = [];
  for (const line of lines) {
    if (openFence === null) {
      const m = line.match(/^(`{3,})sh$/);
      if (m) {
        openFence = m[1];
        buf = [];
      }
    } else if (line === openFence) {
      blocks.push(buf.join("\n"));
      openFence = null;
      buf = [];
    } else {
      buf.push(line);
    }
  }
  return blocks;
}

/** Verify a displayed command option suffix matches the exact statement being persisted. */
function commandEntryMatchesOptionLabel(entry: string, displayedLabel: string): boolean {
  const withoutIndex = displayedLabel.replace(/ \(#\d+\)$/, "");
  if (withoutIndex.endsWith("…")) {
    const prefix = withoutIndex.slice(0, -1);
    return prefix.length > 0 && entry.length > prefix.length && entry.startsWith(prefix);
  }
  return entry === withoutIndex;
}

/**
 * Verify that an allowlist entry the child asks the parent to persist matches the
 * exact displayed grant shown to the human in the prompt title and option label
 * (prevents command-prefix, parent-directory, and title/entry mismatch spoofing).
 */
function isAllowlistEntryBoundToPrompt(
  key: AllowlistSettingKey,
  entry: string,
  rawTitle: string,
  parsedLabel: ParsedPermanentOptionLabel,
): boolean {
  const clean = stripBridgeControlChars(entry, key === "dangerous_command_allowlist");
  if (clean !== entry || !clean.trim()) return false;

  if (key === "outside_cwd_allowlist") {
    const targets: string[] = [];
    for (const match of rawTitle.matchAll(/^Target:\s+(.+)$/gm)) {
      if (match[1]) targets.push(match[1].trim());
    }
    if (targets.length === 0) return false;
    return targets.some((t) => entry === t || (parsedLabel.allowParentDir && entry === path.dirname(t)));
  }

  if (key === "outside_symlinks_cwd_allowlist") {
    const symlinks: string[] = [];
    for (const match of rawTitle.matchAll(/^Symlink:\s+(.+)$/gm)) {
      if (match[1]) symlinks.push(match[1].trim());
    }
    if (symlinks.length === 0) return false;
    return symlinks.includes(entry);
  }

  // dangerous_command_allowlist
  if (
    parsedLabel.displayedCommandLabel !== undefined &&
    !commandEntryMatchesOptionLabel(entry, parsedLabel.displayedCommandLabel)
  ) {
    return false;
  }

  const blocks = extractFencedShellBlocks(rawTitle);
  if (blocks.length === 0) return false;
  for (const block of blocks) {
    if (`\n${block}\n`.includes(`\n${entry}\n`) || normalizeDangerousStatement(block) === entry) {
      return true;
    }
    for (const line of block.split("\n")) {
      if (normalizeDangerousStatement(line) === entry) return true;
    }
  }
  return false;
}

function validatePersistAllowlist(
  raw: unknown,
  selectOptions: string[],
  rawTitle: string,
): { ok: true; value: SelectPersistAllowlist | null } | { ok: false; reason: string } {
  if (raw === undefined) return { ok: true, value: null };
  if (!isPlainRecord(raw)) {
    return { ok: false, reason: "persistAllowlist must be a plain object" };
  }
  const key = raw.key;
  if (typeof key !== "string" || !ALLOWLIST_SETTING_KEYS.has(key)) {
    return { ok: false, reason: "disallowed allowlist key" };
  }
  const allowlistKey = key as AllowlistSettingKey;

  const rawOptionsMap = raw.options;
  if (!isPlainRecord(rawOptionsMap)) {
    return { ok: false, reason: "persistAllowlist.options must be a plain object" };
  }
  const mapEntries = Object.entries(rawOptionsMap);
  if (mapEntries.length === 0 || mapEntries.length > MAX_OPTIONS_COUNT) {
    return { ok: false, reason: "invalid persistAllowlist.options size" };
  }

  const displayedOptionSet = new Set(selectOptions);
  const validatedOptions: Record<string, PersistAllowlistOptionTarget> = Object.create(null);

  for (const [optLabel, rawTarget] of mapEntries) {
    if (stripBridgeControlChars(optLabel, false) !== optLabel || !displayedOptionSet.has(optLabel)) {
      return { ok: false, reason: "persistAllowlist option label not present in displayed options" };
    }
    const parsedLabel = parsePermanentApprovalOptionLabel(allowlistKey, optLabel);
    if (!parsedLabel) {
      return { ok: false, reason: "persistAllowlist option label does not denote permanent approval" };
    }
    if (!isPlainRecord(rawTarget)) {
      return { ok: false, reason: "persistAllowlist target must be an object" };
    }
    const scope = rawTarget.scope;
    if (scope !== "project" && scope !== "global") {
      return { ok: false, reason: "invalid persistAllowlist scope" };
    }
    if (parsedLabel.expectedScope && scope !== parsedLabel.expectedScope) {
      return { ok: false, reason: "persistAllowlist target scope disagrees with displayed option label" };
    }
    const hasEntry = rawTarget.entry !== undefined;
    const hasEntries = rawTarget.entries !== undefined;
    if (hasEntry === hasEntries) {
      return { ok: false, reason: "persistAllowlist target must specify exactly one of entry or entries" };
    }
    if (parsedLabel.batchOnly && !hasEntries) {
      return { ok: false, reason: "batch permanent option requires entries array" };
    }
    if (!parsedLabel.batchOnly && hasEntries) {
      return { ok: false, reason: "single permanent option cannot carry batch entries array" };
    }

    if (hasEntry) {
      if (
        typeof rawTarget.entry !== "string" ||
        rawTarget.entry.trim().length === 0 ||
        rawTarget.entry.length > MAX_TITLE_CHARS ||
        rawTarget.entry.includes("\0")
      ) {
        return { ok: false, reason: "invalid persistAllowlist entry" };
      }
      if (!isAllowlistEntryBoundToPrompt(allowlistKey, rawTarget.entry, rawTitle, parsedLabel)) {
        return { ok: false, reason: "persistAllowlist entry is not bound to displayed prompt grant" };
      }
      validatedOptions[optLabel] = { scope, entry: rawTarget.entry };
    } else {
      if (allowlistKey !== "dangerous_command_allowlist") {
        return { ok: false, reason: "batch persistAllowlist entries only permitted for dangerous_command_allowlist" };
      }
      if (
        !Array.isArray(rawTarget.entries) ||
        rawTarget.entries.length === 0 ||
        rawTarget.entries.length > MAX_OPTIONS_COUNT
      ) {
        return { ok: false, reason: "invalid persistAllowlist entries array" };
      }
      const cleanEntries: string[] = [];
      for (const item of rawTarget.entries) {
        if (
          typeof item !== "string" ||
          item.trim().length === 0 ||
          item.length > MAX_TITLE_CHARS ||
          item.includes("\0") ||
          !isAllowlistEntryBoundToPrompt(allowlistKey, item, rawTitle, parsedLabel)
        ) {
          return { ok: false, reason: "invalid or unbound batch persistAllowlist entry" };
        }
        cleanEntries.push(item);
      }
      validatedOptions[optLabel] = { scope, entries: cleanEntries };
    }
  }

  return { ok: true, value: { key: allowlistKey, options: validatedOptions } };
}

function executeParentAllowlistPersistence(
  targetCwd: string,
  key: AllowlistSettingKey,
  target: PersistAllowlistOptionTarget,
  liveCtx: unknown,
  parentEnv?: NodeJS.ProcessEnv,
): SelectPersistResult {
  if (!targetCwd.trim()) {
    log.warn("confirm_bridge_persist_missing_cwd", { key });
    return { attempted: true, ok: false, error: "missing registered token cwd" };
  }

  const authOpts = { ctx: liveCtx, env: parentEnv };
  if (key === "dangerous_command_allowlist") {
    if (target.entries && target.entries.length > 0) {
      let savedCount = 0;
      let failedCount = 0;
      let firstFailReason: SelectPersistResult["reason"];
      let savedScope: "project" | "global" | undefined;
      for (const stmt of target.entries) {
        const res = addDangerousAllowlistEntry(targetCwd, stmt, target.scope, authOpts);
        if (res.ok) {
          savedCount++;
          savedScope = res.scope;
        } else {
          failedCount++;
          if (!firstFailReason) firstFailReason = res.reason;
        }
      }
      return {
        attempted: true,
        ok: failedCount === 0,
        ...(savedScope ? { scope: savedScope } : {}),
        ...(firstFailReason ? { reason: firstFailReason } : {}),
        savedCount,
        failedCount,
      };
    }
    const res = addDangerousAllowlistEntry(targetCwd, target.entry!, target.scope, authOpts);
    if (res.ok) {
      return { attempted: true, ok: true, scope: res.scope };
    }
    return { attempted: true, ok: false, reason: res.reason };
  }

  const res = addOutsideCwdAllowlistEntry(targetCwd, key, target.entry!, log, authOpts);
  if (res.ok) {
    return { attempted: true, ok: true, scope: res.scope };
  }
  return { attempted: true, ok: false, error: res.error };
}

function createConfirmPromptHandler(
  bridgedUi: BridgedUi,
  options: SubagentConfirmBridgeServerOptions,
  state: PromptHandlerState,
): WsHubRpcHandler {
  let selectQueue: Promise<void> = Promise.resolve();

  return async (params): Promise<BridgeResponse> => {
    if (state.isDisposed()) return { ok: false, error: "closed" };
    const p = (params ?? {}) as Record<string, unknown>;
    const agentName = typeof p.agentName === "string" && p.agentName.trim() ? p.agentName.trim() : "subagent";
    const mode = p.mode === "async" ? "async" : "sync";
    const cwd = typeof p.cwd === "string" ? p.cwd : "";
    const tokenId = typeof p.tokenId === "string" && p.tokenId.trim() ? p.tokenId.trim() : undefined;

    if (p.type === "notify") {
      const message =
        typeof p.message === "string" ? sanitizeBridgeText(p.message, MAX_TITLE_CHARS, true) : "";
      const level: "info" | "warning" | "error" =
        p.level === "warning" || p.level === "error" ? p.level : "info";
      const parentCtx = options.getLiveCtx();
      if (hasInteractiveTui(parentCtx, options.parentEnv) && typeof parentCtx?.ui?.notify === "function" && message) {
        try {
          parentCtx.ui.notify(`[${sanitizeBridgeText(agentName, 128, false)}] ${message}`, level);
        } catch (err) {
          log.debug("ws_confirm_bridge_notify_failed", {
            agent: agentName,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      return { ok: true };
    }

    if (p.type !== "select") {
      return { ok: false, error: "unknown_type" };
    }

    if (
      typeof p.title !== "string" ||
      !Array.isArray(p.options) ||
      p.options.length === 0 ||
      !p.options.every((opt) => typeof opt === "string")
    ) {
      return { ok: false, error: "invalid_request" };
    }

    const rawTitle = stripBridgeControlChars(p.title, true);
    const rawOptions = (p.options as string[]).map((opt) => stripBridgeControlChars(opt, false));
    // Fail closed on oversized select prompts rather than silently truncating destructive command suffixes.
    if (
      rawTitle.length > MAX_TITLE_CHARS ||
      rawOptions.length > MAX_OPTIONS_COUNT ||
      rawOptions.some((opt) => opt.length > MAX_OPTION_CHARS)
    ) {
      log.warn("confirm_bridge_oversized_select_rejected", {
        agent: agentName,
        titleLength: rawTitle.length,
        optionCount: rawOptions.length,
      });
      return { ok: false, error: "invalid_request" };
    }
    const selectOptions = rawOptions.filter((opt) => opt.length > 0);
    if (selectOptions.length === 0) {
      return { ok: false, error: "invalid_request" };
    }

    const persistValidation = validatePersistAllowlist(p.persistAllowlist, selectOptions, rawTitle);
    if (!persistValidation.ok) {
      log.warn("confirm_bridge_invalid_persist_allowlist", {
        agent: agentName,
        reason: persistValidation.reason,
      });
      return { ok: false, error: "invalid_request" };
    }
    const validatedPersistAllowlist = persistValidation.value;
    const tokenCwd = state.resolveTokenCwd ? state.resolveTokenCwd(tokenId, cwd) : cwd;

    const requestTimeoutMs =
      typeof p.timeoutMs === "number" && Number.isFinite(p.timeoutMs) && p.timeoutMs > 0
        ? p.timeoutMs
        : DEFAULT_SELECT_TIMEOUT_MS;
    const expiresAt =
      typeof p.expiresAt === "number" && Number.isFinite(p.expiresAt)
        ? p.expiresAt
        : Date.now() + requestTimeoutMs;

    return await new Promise<BridgeResponse>((resolve) => {
      const run = async () => {
        if (state.isDisposed()) {
          resolve({ ok: false, error: "closed" });
          return;
        }
        if (Date.now() >= expiresAt) {
          log.debug("ws_confirm_bridge_select_expired_in_queue", { agent: agentName });
          resolve({ ok: false, error: "timeout" });
          return;
        }
        const parentCtx = options.getLiveCtx();
        if (!hasInteractiveTui(parentCtx, options.parentEnv)) {
          resolve({ ok: false, error: "no_ui" });
          return;
        }
        const afkBefore = getAfkState(parentCtx);
        if (afkBefore.afkActive) {
          resolve({ ok: false, error: "afk", afkNote: buildAfkDeferredApprovalNote(afkBefore) });
          return;
        }

        const headerAgent = sanitizeBridgeText(agentName, 128, false);
        const headerCwd = sanitizeBridgeText(cwd, 512, false);
        const compactTitle = rawTitle.replace(/^(?:[ \t]*\r?\n)+/, "");
        const prefixedTitle = `[Subagent: ${headerAgent} · ${mode} · ${headerCwd}]\n${compactTitle}`;
        const promptAc = new AbortController();
        const promptEntry = { tokenId, ac: promptAc };
        state.activePrompts.add(promptEntry);
        let expired = false;
        const remainingMs = expiresAt - Date.now();
        if (remainingMs <= 0) {
          state.activePrompts.delete(promptEntry);
          resolve({ ok: false, error: "timeout" });
          return;
        }
        const expiryTimer = setTimeout(() => {
          expired = true;
          try {
            promptAc.abort();
          } catch {
            /* best-effort */
          }
        }, remainingMs);
        expiryTimer.unref?.();

        try {
          const outcome = await Promise.resolve(
            bridgedUi.select(parentCtx, prefixedTitle, selectOptions, {
              blockedKind: "permission",
              signal: promptAc.signal,
            }),
          );
          if (expired) {
            resolve({ ok: false, error: "timeout" });
            return;
          }
          if (state.isDisposed() || promptAc.signal.aborted) {
            resolve({ ok: false, error: "closed" });
            return;
          }
          // Re-check interactive TUI and AFK state even when a selection resolved.
          const liveCtxAfter = options.getLiveCtx();
          if (!hasInteractiveTui(liveCtxAfter, options.parentEnv)) {
            resolve({ ok: false, error: "no_ui" });
            return;
          }
          const afkAfter = getAfkState(liveCtxAfter);
          if (afkAfter.afkActive) {
            resolve({ ok: false, error: "afk", afkNote: buildAfkDeferredApprovalNote(afkAfter) });
            return;
          }
          let persisted: SelectPersistResult | undefined;
          if (
            validatedPersistAllowlist &&
            typeof outcome === "string" &&
            selectOptions.includes(outcome) &&
            Object.prototype.hasOwnProperty.call(validatedPersistAllowlist.options, outcome)
          ) {
            const target = validatedPersistAllowlist.options[outcome];
            persisted = executeParentAllowlistPersistence(
              tokenCwd,
              validatedPersistAllowlist.key,
              target,
              liveCtxAfter,
              options.parentEnv,
            );
            log.info("confirm_bridge_parent_allowlist_persisted", {
              agent: agentName,
              key: validatedPersistAllowlist.key,
              ok: persisted.ok,
              scope: persisted.scope ?? null,
              reason: persisted.reason ?? null,
            });
          }
          resolve({ ok: true, value: outcome ?? null, ...(persisted ? { persisted } : {}) });
        } catch (err) {
          if (expired) {
            resolve({ ok: false, error: "timeout" });
            return;
          }
          log.warn("ws_confirm_bridge_select_failed", {
            agent: agentName,
            error: err instanceof Error ? err.message : String(err),
          });
          resolve({ ok: false, error: "prompt_failed" });
        } finally {
          clearTimeout(expiryTimer);
          state.activePrompts.delete(promptEntry);
        }
      };
      selectQueue = selectQueue.then(run, run);
    });
  };
}

/**
 * Attach a parent-side `confirm:prompt` RPC handler on a connected `pi-ws-server` peer client
 * so child/peer `confirm.request` calls flow through the interactive parent TUI with strict
 * FIFO serialization, AFK, and fail-closed guarantees (#1891).
 */
export function attachWsHubConfirmBridge(
  client: WsHubClient,
  pi: ExtensionAPI,
  options: SubagentConfirmBridgeServerOptions,
): () => void {
  const bridgedUi = options.bridgedUi ?? createBridgedUi(pi);
  const activePrompts = new Set<{ tokenId?: string; ac: AbortController }>();
  let disposed = false;

  const handler = createConfirmPromptHandler(bridgedUi, options, {
    isDisposed: () => disposed,
    activePrompts,
  });

  client.addCapabilities?.(["confirm"]);
  const off = client.handleRpc("confirm", "prompt", handler);

  const detach = () => {
    if (disposed) return;
    disposed = true;
    for (const entry of [...activePrompts]) {
      try {
        entry.ac.abort();
      } catch {
        /* best-effort */
      }
    }
    activePrompts.clear();
    off();
  };
  pi.on("session_shutdown", detach);
  return detach;
}

interface TrackedIssuedToken {
  confirmToken: string;
  tokenId: string | null;
  cwd: string;
  revoked: boolean;
  client: WsHubClient;
  detachAbort?: () => void;
}

/**
 * Parent-side confirmation bridge backed 100% by `pi-ws-server` (`confirm.*` RPC).
 * Zero local Unix domain sockets or `.sock` files.
 */
export function createSubagentConfirmBridgeServer(
  pi: ExtensionAPI,
  options: SubagentConfirmBridgeServerOptions,
): SubagentConfirmBridgeServer {
  const bridgedUi = options.bridgedUi ?? createBridgedUi(pi);
  const activePrompts = new Set<{ tokenId?: string; ac: AbortController }>();
  const issuedTokens = new Set<TrackedIssuedToken>();
  const pendingOps = new Set<Promise<void>>();
  let closed = false;

  const handler = createConfirmPromptHandler(bridgedUi, options, {
    isDisposed: () => closed,
    activePrompts,
    resolveTokenCwd: (tokenId, fallbackCwd) => {
      if (tokenId) {
        for (const rec of issuedTokens) {
          if (!rec.revoked && rec.tokenId === tokenId) {
            return rec.cwd;
          }
        }
      }
      return fallbackCwd;
    },
  });

  const resolveKey = (): string => {
    if (options.sessionKey) return options.sessionKey;
    const ctx = options.getLiveCtx();
    return ctx ? resolveBridgeSessionKey(ctx) : DEFAULT_BRIDGE_SESSION_KEY;
  };

  const cleanupFns: Array<() => void> = [];

  if (options.wsClient) {
    options.wsClient.addCapabilities?.(["confirm"]);
    cleanupFns.push(options.wsClient.handleRpc("confirm", "prompt", handler));
  } else {
    cleanupFns.push(registerWsHubRpcHandler("confirm", "prompt", handler, resolveKey()));
    const emitRegister = () => {
      if (closed) return;
      try {
        pi.events?.emit("ws-hub:register-rpc", { domain: "confirm", method: "prompt", handler });
      } catch (err) {
        log.debug("confirm_bridge_event_register_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    };
    emitRegister();
    const offReq = pi.events?.on?.("ws-hub:request-handlers", emitRegister);
    if (typeof offReq === "function") cleanupFns.push(offReq);
  }

  function trackOp(p: Promise<unknown>): void {
    const tracked = p.then(
      () => {},
      () => {},
    );
    pendingOps.add(tracked);
    void tracked.finally(() => {
      pendingOps.delete(tracked);
    });
  }

  function abortPromptsForToken(tokenId: string | null): void {
    if (!tokenId) return;
    for (const entry of [...activePrompts]) {
      if (entry.tokenId !== tokenId) continue;
      try {
        entry.ac.abort();
      } catch {
        /* best-effort */
      }
    }
  }

  function revokeRecord(rec: TrackedIssuedToken): void {
    if (rec.revoked) return;
    rec.revoked = true;
    issuedTokens.delete(rec);
    rec.detachAbort?.();
    rec.detachAbort = undefined;
    abortPromptsForToken(rec.tokenId);
    if (rec.tokenId && rec.client.isConnected()) {
      const tid = rec.tokenId;
      trackOp(
        rec.client.rpc("confirm", "revoke_token", { tokenId: tid }).catch((err) => {
          log.debug("confirm_bridge_revoke_rpc_failed", {
            tokenId: tid,
            error: err instanceof Error ? err.message : String(err),
          });
        }),
      );
    }
  }

  function close(): void {
    if (closed) return;
    closed = true;
    for (const rec of [...issuedTokens]) {
      revokeRecord(rec);
    }
    for (const entry of [...activePrompts]) {
      try {
        entry.ac.abort();
      } catch {
        /* best-effort */
      }
    }
    activePrompts.clear();
    for (const fn of cleanupFns.splice(0)) {
      try {
        fn();
      } catch {
        /* best-effort */
      }
    }
  }

  pi.on("session_shutdown", close);

  function resolveLiveClient(): WsHubClient | null {
    if (options.wsClient) return options.wsClient;
    const key = resolveKey();
    return publishedWsHubClient(key) ?? publishedWsHubClient(DEFAULT_BRIDGE_SESSION_KEY);
  }

  function resolveChildWsUrl(): string | null {
    if (options.wsClientUrl && isWsHubConfirmUrl(options.wsClientUrl.trim())) {
      return options.wsClientUrl.trim();
    }
    const conn = resolveWsHubConnection({ env: options.parentEnv });
    return conn?.wsClientUrl ?? null;
  }

  return {
    issueToken(input: SubagentConfirmTokenInput): IssuedConfirmBridgeToken {
      if (closed) {
        throw new Error("Subagent confirm bridge server is closed");
      }
      const client = resolveLiveClient();
      const wsUrl = resolveChildWsUrl();
      if (!client || !wsUrl) {
        throw new Error("pi-ws-server confirmation bridge unavailable");
      }

      const confirmToken = crypto.randomBytes(32).toString("hex");
      const rec: TrackedIssuedToken = {
        confirmToken,
        tokenId: null,
        cwd: input.cwd,
        revoked: false,
        client,
      };
      issuedTokens.add(rec);

      if (input.abortSignal) {
        if (input.abortSignal.aborted) {
          revokeRecord(rec);
        } else {
          const onAbort = () => revokeRecord(rec);
          input.abortSignal.addEventListener("abort", onAbort, { once: true });
          rec.detachAbort = () => {
            input.abortSignal?.removeEventListener("abort", onAbort);
          };
        }
      }

      let tokenReady: Promise<void> = Promise.resolve();
      if (!rec.revoked) {
        tokenReady = client
          .rpc<{ confirmToken: string; tokenId: string }>("confirm", "issue_token", {
            confirmToken,
            agentName: input.agentName,
            mode: input.mode,
            cwd: input.cwd,
          })
          .then(async (res) => {
            const tokenId = typeof res?.tokenId === "string" ? res.tokenId : null;
            rec.tokenId = tokenId;
            if ((rec.revoked || closed) && tokenId && client.isConnected()) {
              abortPromptsForToken(tokenId);
              await client.rpc("confirm", "revoke_token", { tokenId }).catch(() => {});
            }
          })
          .catch((err) => {
            log.warn("confirm_bridge_issue_rpc_failed", {
              agent: input.agentName,
              mode: input.mode,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        trackOp(tokenReady);
      }

      log.debug("confirm_bridge_token_issued", {
        agent: input.agentName,
        mode: input.mode,
      });

      return {
        env: {
          [CONFIRM_BRIDGE_URL_ENV]: wsUrl,
          [CONFIRM_BRIDGE_TOKEN_ENV]: confirmToken,
        },
        tokenReady,
        revoke: () => {
          revokeRecord(rec);
          log.debug("confirm_bridge_token_revoked", {
            agent: input.agentName,
            mode: input.mode,
          });
        },
      };
    },

    async whenReady(): Promise<void> {
      while (pendingOps.size > 0) {
        await Promise.all([...pendingOps]);
      }
    },

    close,
  };
}

/**
 * Forward a single `confirm.request` (`select` or `notify`) over `pi-ws-server`.
 * Always fails closed (`null`) on connection failure, timeout, or invalid response.
 */
export function sendWsHubConfirmRequest(
  wsUrl: string,
  payload: Record<string, unknown>,
  timeoutMs: number,
  wsToken?: string,
): Promise<BridgeResponse | null> {
  return new Promise((resolve) => {
    let settled = false;
    const client = createWsHubClient({
      url: wsUrl,
      token: wsToken,
      reconnect: false,
      defaultRpcTimeoutMs: timeoutMs,
      unrefSocket: true,
    });
    const finish = (res: BridgeResponse | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        client.close();
      } catch {
        /* ignore */
      }
      resolve(res);
    };
    const timer = setTimeout(() => {
      log.warn("ws_confirm_bridge_client_timeout", { type: payload.type, timeoutMs });
      finish(null);
    }, timeoutMs + 1_000);
    timer.unref?.();

    client.onClose(() => finish(null));
    client.onWelcome(() => {
      void client
        .rpc<BridgeResponse>(
          "confirm",
          "request",
          { ...payload, confirmToken: payload.token, timeoutMs },
          { timeoutMs },
        )
        .then((resp) => {
          if (resp && typeof resp === "object" && typeof resp.ok === "boolean") {
            finish(resp);
          } else {
            finish(null);
          }
        })
        .catch(() => finish(null));
    });
    client.connect();
  });
}

/**
 * Child-side `BashPolicyUi` adapter that forwards security confirmation prompts
 * to the interactive parent 100% over `pi-ws-server` (`ws://`/`wss://`).
 *
 * Returns `null` unless running inside a subagent child (`PI_SUBAGENT_CHILD === "1"`)
 * with `__PI_CONFIRM_BRIDGE_URL` set to a `ws://`/`wss://` URL and
 * `__PI_CONFIRM_BRIDGE_TOKEN` populated.
 */
export function createParentConfirmBridgeUi(
  options?: ParentConfirmBridgeUiOptions,
): ParentConfirmBridgeUi | null {
  const env = options?.env ?? process.env;
  if (env.PI_SUBAGENT_CHILD !== "1") return null;

  const wsUrl = (env[CONFIRM_BRIDGE_URL_ENV] ?? "").trim();
  const token = (env[CONFIRM_BRIDGE_TOKEN_ENV] ?? "").trim();
  const wsHubToken = (options?.wsHubToken ?? env.PI_WS_TOKEN ?? "").trim() || undefined;
  const shouldConsume = options?.consumeEnv ?? (options?.env === undefined || env === process.env);
  if (shouldConsume) {
    delete env[CONFIRM_BRIDGE_URL_ENV];
    delete env[CONFIRM_BRIDGE_TOKEN_ENV];
  }
  if (!wsUrl || !token || !isWsHubConfirmUrl(wsUrl)) return null;

  const selectTimeoutMs =
    typeof options?.selectTimeoutMs === "number" && options.selectTimeoutMs > 0
      ? options.selectTimeoutMs
      : DEFAULT_SELECT_TIMEOUT_MS;
  const notifyTimeoutMs =
    typeof options?.notifyTimeoutMs === "number" && options.notifyTimeoutMs > 0
      ? options.notifyTimeoutMs
      : DEFAULT_NOTIFY_TIMEOUT_MS;
  const initializedAt = Date.now();

  async function sendWithInitialAuthRetry(
    payload: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<BridgeResponse | null> {
    const first = await sendWsHubConfirmRequest(wsUrl, payload, timeoutMs, wsHubToken);
    if (
      first &&
      !first.ok &&
      first.error === "unauthorized" &&
      Date.now() - initializedAt <= INITIAL_AUTH_RETRY_WINDOW_MS &&
      timeoutMs > INITIAL_AUTH_RETRY_DELAY_MS
    ) {
      // Async parent spawn may still be finishing confirm.issue_token registration; retry once.
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, INITIAL_AUTH_RETRY_DELAY_MS);
        t.unref?.();
      });
      return await sendWsHubConfirmRequest(
        wsUrl,
        payload,
        Math.max(1, timeoutMs - INITIAL_AUTH_RETRY_DELAY_MS),
        wsHubToken,
      );
    }
    return first;
  }

  return {
    async select(
      title: string,
      selectOptions: string[],
      callOpts?: ParentConfirmBridgeSelectOptions,
    ): Promise<string | undefined> {
      const payload: Record<string, unknown> = {
        token,
        type: "select",
        title,
        options: selectOptions,
      };
      if (callOpts?.persistAllowlist !== undefined) {
        payload.persistAllowlist = callOpts.persistAllowlist;
      }
      const resp = await sendWithInitialAuthRetry(payload, selectTimeoutMs);
      if (!resp) return undefined;
      if (!resp.ok) {
        if (resp.error === "afk" && typeof resp.afkNote === "string" && resp.afkNote.trim()) {
          try {
            (callOpts?.onAfkNote ?? options?.onAfkNote)?.(resp.afkNote);
          } catch {
            /* best-effort */
          }
        }
        return undefined;
      }
      if (typeof resp.value !== "string" || !selectOptions.includes(resp.value)) {
        return undefined;
      }
      if (resp.persisted && typeof resp.persisted === "object" && resp.persisted.attempted === true) {
        try {
          callOpts?.onPersisted?.(resp.persisted);
        } catch {
          /* best-effort */
        }
      }
      return resp.value;
    },

    async notify(message: string, level: "info" | "warning" | "error"): Promise<void> {
      await sendWithInitialAuthRetry(
        { token, type: "notify", message, level },
        notifyTimeoutMs,
      );
    },
  };
}
