/**
 * Unified Settings Mutation Authority (Issue #1941).
 *
 * Single non-forgeable authorization gate governing ALL runtime mutations to
 * `pi-config-settings.json(c)` across interactive TUI overlays, `settings_set`,
 * interactive confirmation allowlists, PiDash browser UI, and `pi-ws-server` RPCs.
 *
 * Zero `@earendil-works/*` or `typebox` runtime imports so standalone daemons
 * (`scripts/pi-ws-server.ts`, `scripts/pidash-server.ts`, `scripts/ws-hub/*`)
 * can share the exact same authority without violating architecture boundaries.
 */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { hasInteractiveTui, isBrowserDispatch, isHeadlessChildSession } from "../shared/live-ctx.js";
import { createLogger } from "../shared/logger.js";
import {
  bindSettingsAuthorityWriters,
  getGlobalSettingsPath,
  getSettingsPath,
  type SettingMutation,
  type SettingsScope,
  type UpdateSettingOptions,
  type UpdateSettingResult,
} from "./project-settings.js";

const log = createLogger("settings-authority");

// Bind low-level persistence writers once at module load and permanently seal `project-settings.ts`.
const {
  updateSettingsTransaction: boundUpdateSettingsTransaction,
  writeSettingsFile: boundWriteSettingsFile,
} = bindSettingsAuthorityWriters();

/**
 * Private non-registered symbol brand (never `Symbol.for`).
 * External modules, JSON payloads, and RPC callers cannot forge a proof object.
 */
const SETTINGS_AUTH_BRAND = Symbol("pi-config.settingsMutationAuthority");

export type SettingsMutationChannel =
  | "interactive_tui"
  | "settings_set_tool"
  | "pidash_browser_ui"
  | "interactive_confirm_allowlist"
  | "ws_hub_authorized";

export type SettingsRpcAuthChannel = "interactive_tui" | "pidash_browser_ui";

export type AllowlistSettingKey =
  | "dangerous_command_allowlist"
  | "outside_cwd_allowlist"
  | "outside_symlinks_cwd_allowlist";

export const ALLOWLIST_SETTING_KEYS: ReadonlySet<string> = new Set<AllowlistSettingKey>([
  "dangerous_command_allowlist",
  "outside_cwd_allowlist",
  "outside_symlinks_cwd_allowlist",
]);

export interface SettingsMutationProof {
  readonly [SETTINGS_AUTH_BRAND]: true;
  readonly channel: SettingsMutationChannel;
  readonly source: string;
  /** Optional key restriction: when present, every mutated key must be listed here. */
  readonly allowedKeys?: readonly string[];
}

export type SettingsMutationAuthResult =
  | { ok: true; proof: SettingsMutationProof }
  | { ok: false; reason: "forbidden"; error: string };

/** Minimal structural subset of `WsHubRpcContext` to avoid coupling to `scripts/ws-hub/hub.ts`. */
export interface WsHubSettingsCallerContext {
  readonly callerRole: "peer" | "client";
  readonly callerSessionId?: string;
  readonly remoteCaller: boolean;
  readonly isLoopback?: boolean;
  readonly token?: {
    readonly role?: "peer" | "client";
    readonly remote?: boolean;
    readonly machine?: string;
  } | null;
  readonly remoteMachine?: { readonly alias?: string } | null;
}

export const SETTINGS_RPC_ACTION_RUNTIME_SETTINGS_SET = "runtime.command.settings-set";

const APPROVAL_HMAC_KEY_FILENAME = ".approval-hmac-key";
const SETTINGS_KEY_DERIVATION_DOMAIN = "pi-config:settings-authority-key:v1";
const RPC_PROOF_VERSION = "v1";
const DEFAULT_RPC_PROOF_TTL_MS = 60_000;
const MAX_CLOCK_SKEW_MS = 5_000;
const MAX_REPLAY_ENTRIES_PER_SCOPE = 4096;

let settingsAuthSecretPathOverride: string | null = null;
let fallbackProcessSecret: Buffer | null = null;

/** Per-scope single-use nonce store preventing replay within the proof TTL window. */
const seenNoncesByScope = new Map<string, Map<string, number>>();

/** Test hook: redirect the daemon-internal settings auth key file into a temp directory. */
export function setSettingsAuthSecretPathForTests(filePath: string | null): void {
  settingsAuthSecretPathOverride = filePath;
}

/** Test hook: clear in-memory replay nonce caches. */
export function clearSettingsAuthReplayCacheForTests(): void {
  seenNoncesByScope.clear();
}

function resolveSettingsAuthSecretPath(homeDir = homedir()): string {
  if (settingsAuthSecretPathOverride) return settingsAuthSecretPathOverride;
  return join(homeDir, ".pi", "agent", APPROVAL_HMAC_KEY_FILENAME);
}

/** Canonical HMAC binding string tying a `/ws/peer` settings RPC proof to its registered session. */
export function buildSettingsRpcSessionBinding(sessionId: string): string {
  return `session:${sessionId.trim()}`;
}

/** Canonical HMAC binding string tying a PiDash `settings-set` proof to its exact target session, scope, and key. */
export function buildSettingsRpcTargetBinding(sessionId: string, scope: unknown, key: unknown): string {
  return `target:${sessionId.trim()}:scope:${String(scope ?? "").trim()}:key:${String(key ?? "").trim()}`;
}

function isPathInsideTempTree(targetPath: string): boolean {
  const realTmp = (() => {
    try {
      return realpathSync(tmpdir());
    } catch {
      return resolve(tmpdir());
    }
  })();
  const resolved = resolve(targetPath);
  const rel = relative(realTmp, resolved);
  return rel !== "" && !rel.startsWith("..") && !rel.startsWith("/");
}

function readHexSecretFile(filePath: string): Buffer | null {
  try {
    const st = lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink() || st.size > 4096) return null;
    const raw = readFileSync(filePath, "utf8").trim();
    if (!raw || raw.length % 2 !== 0 || !/^[a-f0-9]+$/i.test(raw)) return null;
    const buf = Buffer.from(raw, "hex");
    return buf.length >= 16 ? buf : null;
  } catch {
    return null;
  }
}

function loadOrCreateRawSettingsSecret(opts?: {
  secret?: Buffer | string;
  secretPath?: string;
  homeDir?: string;
}): Buffer | null {
  if (opts?.secret !== undefined) {
    const buf = Buffer.isBuffer(opts.secret) ? opts.secret : Buffer.from(String(opts.secret), "utf8");
    return buf.length > 0 ? buf : null;
  }

  const keyPath = opts?.secretPath ?? resolveSettingsAuthSecretPath(opts?.homeDir);
  const existing = readHexSecretFile(keyPath);
  if (existing) return existing;

  // Under unguarded NODE_TEST_CONTEXT outside tmpdir, never create files in real ~/.pi.
  if (process.env.NODE_TEST_CONTEXT !== undefined && !isPathInsideTempTree(keyPath)) {
    if (!fallbackProcessSecret) fallbackProcessSecret = randomBytes(32);
    return fallbackProcessSecret;
  }

  const generated = randomBytes(32);
  try {
    mkdirSync(dirname(keyPath), { recursive: true, mode: 0o700 });
    writeFileSync(keyPath, generated.toString("hex"), { mode: 0o600, flag: "wx" });
    return generated;
  } catch (err: any) {
    if (err?.code === "EEXIST") {
      return readHexSecretFile(keyPath);
    }
    log.warn("settings_auth_secret_create_failed", {
      keyPath,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

function deriveSettingsAuthKey(opts?: {
  secret?: Buffer | string;
  secretPath?: string;
  homeDir?: string;
}): Buffer | null {
  const raw = loadOrCreateRawSettingsSecret(opts);
  if (!raw) return null;
  return createHmac("sha256", raw).update(SETTINGS_KEY_DERIVATION_DOMAIN).digest();
}

function makeProof(
  channel: SettingsMutationChannel,
  source: string,
  allowedKeys?: readonly string[],
): SettingsMutationProof {
  return Object.freeze({
    [SETTINGS_AUTH_BRAND]: true as const,
    channel,
    source,
    ...(allowedKeys ? { allowedKeys: Object.freeze([...allowedKeys]) } : {}),
  });
}

/** Runtime verification that `value` was minted by this authority module. */
export function isValidSettingsMutationProof(value: unknown): value is SettingsMutationProof {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as Record<symbol, unknown>)[SETTINGS_AUTH_BRAND] === true &&
    typeof (value as SettingsMutationProof).channel === "string" &&
    typeof (value as SettingsMutationProof).source === "string"
  );
}

/**
 * Mint a short-lived, action-bound HMAC-SHA256 capability token for `pi-ws-server`
 * settings mutations (interactive TUI `/coms-machines` and authenticated PiDash browser UI).
 *
 * Requires a verified in-process `SettingsMutationProof` with channel `interactive_tui`
 * or `pidash_browser_ui`, fails closed in headless child sessions, and never reads
 * any secret from `process.env`.
 */
export function mintSettingsRpcAuth(
  proof: SettingsMutationProof,
  opts: {
    action: string;
    binding: string;
    secret?: Buffer | string;
    secretPath?: string;
    homeDir?: string;
    now?: number;
    env?: NodeJS.ProcessEnv;
  },
): string {
  if (!isValidSettingsMutationProof(proof)) {
    log.warn("settings_rpc_mint_denied_invalid_proof", { action: opts.action });
    throw new Error("Forbidden: mintSettingsRpcAuth requires a verified SettingsMutationProof");
  }
  if (isHeadlessChildSession(opts.env ?? process.env)) {
    log.warn("settings_rpc_mint_denied_headless", { action: opts.action, channel: proof.channel });
    throw new Error("Forbidden: headless subagent and supervised peer sessions cannot mint settings RPC auth");
  }
  // The hub signs a checked browser change again for a session on another machine.
  const channel = proof.channel === "ws_hub_authorized" ? "pidash_browser_ui" : proof.channel;
  if (channel !== "interactive_tui" && channel !== "pidash_browser_ui") {
    log.warn("settings_rpc_mint_denied_channel", { action: opts.action, channel: proof.channel });
    throw new Error(`Forbidden: proof channel "${proof.channel}" cannot mint settings RPC auth`);
  }
  const binding = typeof opts.binding === "string" ? opts.binding.trim() : "";
  if (!binding) {
    log.warn("settings_rpc_mint_denied_missing_binding", { action: opts.action, channel: proof.channel });
    throw new Error("Forbidden: mintSettingsRpcAuth requires a non-empty caller/target binding");
  }
  const key = deriveSettingsAuthKey(opts);
  if (!key) {
    throw new Error("Unable to derive daemon-internal settings authorization key");
  }
  const tsMs = String(Math.floor(opts.now ?? Date.now()));
  const nonceHex = randomBytes(16).toString("hex");
  const payload = `${RPC_PROOF_VERSION}\0${channel}\0${opts.action}\0${binding}\0${tsMs}\0${nonceHex}`;
  const sigHex = createHmac("sha256", key).update(payload).digest("hex");
  return `${RPC_PROOF_VERSION}.${channel}.${tsMs}.${nonceHex}.${sigHex}`;
}

function recordNonceOnce(scope: string, nonce: string, expiresAtMs: number, nowMs: number): boolean {
  let store = seenNoncesByScope.get(scope);
  if (!store) {
    store = new Map();
    seenNoncesByScope.set(scope, store);
  }
  if (store.size >= MAX_REPLAY_ENTRIES_PER_SCOPE) {
    for (const [k, exp] of store) {
      if (exp <= nowMs) store.delete(k);
    }
    while (store.size >= MAX_REPLAY_ENTRIES_PER_SCOPE) {
      const oldestKey = store.keys().next().value;
      if (oldestKey === undefined) break;
      store.delete(oldestKey);
    }
  }
  const existingExp = store.get(nonce);
  if (existingExp !== undefined && existingExp > nowMs) {
    return false;
  }
  store.set(nonce, expiresAtMs);
  return true;
}

/**
 * Verify a short-lived action-bound HMAC-SHA256 capability token.
 * Fails closed on malformed, expired, replayed, wrong-channel, or wrong-action tokens.
 */
export function verifySettingsRpcAuth(
  token: unknown,
  opts: {
    action: string;
    binding: string;
    allowedChannels: readonly SettingsRpcAuthChannel[];
    replayScope?: string;
    secret?: Buffer | string;
    secretPath?: string;
    homeDir?: string;
    now?: number;
    ttlMs?: number;
  },
): { ok: true; channel: SettingsRpcAuthChannel } | { ok: false; error: string } {
  const binding = typeof opts.binding === "string" ? opts.binding.trim() : "";
  if (!binding) {
    return { ok: false, error: "Missing settings authorization binding" };
  }
  if (typeof token !== "string" || token.length === 0 || token.length > 512) {
    return { ok: false, error: "Missing or invalid settings authorization proof" };
  }
  const parts = token.split(".");
  if (parts.length !== 5) {
    return { ok: false, error: "Malformed settings authorization proof" };
  }
  const [version, channelRaw, tsRaw, nonceHex, sigHex] = parts as [string, string, string, string, string];
  if (version !== RPC_PROOF_VERSION) {
    return { ok: false, error: "Unsupported settings authorization proof version" };
  }
  if (channelRaw !== "interactive_tui" && channelRaw !== "pidash_browser_ui") {
    return { ok: false, error: "Invalid settings authorization channel" };
  }
  if (!opts.allowedChannels.includes(channelRaw)) {
    return { ok: false, error: `Settings authorization channel "${channelRaw}" is not permitted for ${opts.action}` };
  }
  if (!/^\d{1,16}$/.test(tsRaw) || !/^[a-f0-9]{32}$/i.test(nonceHex) || !/^[a-f0-9]{64}$/i.test(sigHex)) {
    return { ok: false, error: "Malformed settings authorization proof fields" };
  }
  const tsMs = Number(tsRaw);
  const nowMs = opts.now ?? Date.now();
  const ttlMs = opts.ttlMs ?? DEFAULT_RPC_PROOF_TTL_MS;
  if (!Number.isFinite(tsMs) || nowMs - tsMs > ttlMs || tsMs - nowMs > MAX_CLOCK_SKEW_MS) {
    return { ok: false, error: "Expired settings authorization proof" };
  }

  const key = deriveSettingsAuthKey(opts);
  if (!key) {
    return { ok: false, error: "Settings authorization secret is unavailable" };
  }
  const payload = `${RPC_PROOF_VERSION}\0${channelRaw}\0${opts.action}\0${binding}\0${tsRaw}\0${nonceHex}`;
  const expectedHex = createHmac("sha256", key).update(payload).digest("hex");
  const actualBuf = Buffer.from(sigHex, "hex");
  const expectedBuf = Buffer.from(expectedHex, "hex");
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    return { ok: false, error: "Invalid settings authorization proof signature" };
  }

  const replayScope = opts.replayScope ?? "default";
  if (!recordNonceOnce(replayScope, nonceHex, tsMs + ttlMs, nowMs)) {
    return { ok: false, error: "Replayed settings authorization proof" };
  }

  return { ok: true, channel: channelRaw };
}

/** Authorize a settings mutation initiated from an interactive local TUI slash command. */
export function authorizeInteractiveTuiSettingsMutation(
  ctx: unknown,
  source: string,
  env: NodeJS.ProcessEnv = process.env,
): SettingsMutationAuthResult {
  if (isHeadlessChildSession(env)) {
    log.warn("settings_auth_denied_headless", { channel: "interactive_tui", source });
    return {
      ok: false,
      reason: "forbidden",
      error: "Headless subagent and supervised peer sessions are not authorized to mutate settings",
    };
  }
  if (isBrowserDispatch(ctx) || !hasInteractiveTui(ctx, env)) {
    log.warn("settings_auth_denied_non_tui", {
      channel: "interactive_tui",
      source,
      browserDispatch: isBrowserDispatch(ctx),
    });
    return {
      ok: false,
      reason: "forbidden",
      error: `${source} settings mutations require a local interactive TUI session`,
    };
  }
  return { ok: true, proof: makeProof("interactive_tui", source) };
}

/**
 * Authorize a settings mutation approved via the code-enforced `settings_set` local terminal prompt.
 * Evaluates the raw `ctx.ui.select()` answer directly against `approveChoice`.
 */
export function authorizeSettingsSetToolMutation(
  ctx: unknown,
  approval: { choice: string | undefined; approveChoice: string },
  source = "settings_set",
  env: NodeJS.ProcessEnv = process.env,
): SettingsMutationAuthResult {
  if (isHeadlessChildSession(env)) {
    log.warn("settings_auth_denied_headless", { channel: "settings_set_tool", source });
    return {
      ok: false,
      reason: "forbidden",
      error: "Headless subagent and supervised peer sessions cannot execute settings_set",
    };
  }
  if (isBrowserDispatch(ctx) || !hasInteractiveTui(ctx, env)) {
    log.warn("settings_auth_denied_non_tui", {
      channel: "settings_set_tool",
      source,
      browserDispatch: isBrowserDispatch(ctx),
    });
    return {
      ok: false,
      reason: "forbidden",
      error: "settings_set requires local interactive TUI approval",
    };
  }
  if (
    typeof approval?.approveChoice !== "string" ||
    approval.approveChoice.length === 0 ||
    approval.choice !== approval.approveChoice
  ) {
    log.warn("settings_auth_denied_unapproved", {
      channel: "settings_set_tool",
      source,
      choice: approval?.choice ?? "cancelled",
    });
    return {
      ok: false,
      reason: "forbidden",
      error: "settings_set requires explicit user approval",
    };
  }
  return { ok: true, proof: makeProof("settings_set_tool", source) };
}

/**
 * Authorize an interactive confirmation allowlist persistence (dangerous command / outside-CWD allowlists).
 * Strictly scopes the minted proof to `opts.allowedKey` (must be in `ALLOWLIST_SETTING_KEYS`),
 * requires `opts.confirmed === true`, and fails closed in headless child sessions or non-TUI ctx.
 */
export function authorizeInteractiveConfirmAllowlistMutation(
  source: string,
  opts: {
    allowedKey: AllowlistSettingKey;
    confirmed: boolean;
    ctx?: unknown;
    env?: NodeJS.ProcessEnv;
  },
): SettingsMutationAuthResult {
  const env = opts?.env ?? process.env;
  if (isHeadlessChildSession(env)) {
    log.warn("settings_auth_denied_headless", { channel: "interactive_confirm_allowlist", source });
    return {
      ok: false,
      reason: "forbidden",
      error: "Headless subagent and supervised peer sessions cannot persist allowlist settings",
    };
  }
  if (!opts || !ALLOWLIST_SETTING_KEYS.has(opts.allowedKey)) {
    log.warn("settings_auth_denied_invalid_allowlist_key", {
      channel: "interactive_confirm_allowlist",
      source,
      allowedKey: opts?.allowedKey ?? null,
    });
    return {
      ok: false,
      reason: "forbidden",
      error: "Allowlist authorization is restricted to allowlist setting keys",
    };
  }
  if (opts.confirmed !== true) {
    log.warn("settings_auth_denied_allowlist_unconfirmed", {
      channel: "interactive_confirm_allowlist",
      source,
      allowedKey: opts.allowedKey,
    });
    return {
      ok: false,
      reason: "forbidden",
      error: "Allowlist persistence requires explicit user confirmation",
    };
  }
  if (opts.ctx !== undefined && (isBrowserDispatch(opts.ctx) || !hasInteractiveTui(opts.ctx, env))) {
    log.warn("settings_auth_denied_non_tui", { channel: "interactive_confirm_allowlist", source });
    return {
      ok: false,
      reason: "forbidden",
      error: "Allowlist persistence requires a local interactive TUI session",
    };
  }
  return { ok: true, proof: makeProof("interactive_confirm_allowlist", source, [opts.allowedKey]) };
}

/**
 * Authorize `pidash-server` to relay a browser UI `settings-set` command to `pi-ws-server`.
 * Requires BOTH a validated browser same-origin `Origin` header AND a verified per-daemon
 * `HttpOnly; SameSite=Strict` `pidash_ui_session` cookie issued on `GET /`.
 */
export function authorizePidashServerBrowserRelay(opts: {
  hasValidOrigin: boolean;
  hasValidUiSession: boolean;
  env?: NodeJS.ProcessEnv;
  source?: string;
}): SettingsMutationAuthResult {
  const env = opts.env ?? process.env;
  const source = opts.source ?? "pidash-server-browser-ui";
  if (isHeadlessChildSession(env)) {
    log.warn("settings_auth_denied_headless", { channel: "pidash_browser_ui", source });
    return {
      ok: false,
      reason: "forbidden",
      error: "Headless subagent and supervised peer sessions cannot relay browser settings mutations",
    };
  }
  if (!opts.hasValidOrigin || !opts.hasValidUiSession) {
    log.warn("settings_auth_denied_pidash_browser_session", {
      source,
      hasValidOrigin: opts.hasValidOrigin,
      hasValidUiSession: opts.hasValidUiSession,
    });
    return {
      ok: false,
      reason: "forbidden",
      error:
        "Forbidden: settings-set requires an authenticated PiDash browser UI session (reload PiDash tab if the daemon restarted)",
    };
  }
  return { ok: true, proof: makeProof("pidash_browser_ui", source) };
}

/**
 * Authorize a PiDash browser UI settings mutation inside a live Pi session.
 * Requires a valid daemon-internal HMAC proof stamped by `pidash-server` and
 * fails closed in headless subagent/supervised-peer sessions.
 */
export function authorizePidashBrowserSettingsMutation(opts: {
  proofToken: unknown;
  binding: string;
  action?: string;
  ctx?: unknown;
  env?: NodeJS.ProcessEnv;
  secret?: Buffer | string;
  secretPath?: string;
  homeDir?: string;
  replayScope?: string;
  source?: string;
}): SettingsMutationAuthResult {
  const env = opts.env ?? process.env;
  const source = opts.source ?? "pidash-browser-ui";
  if (isHeadlessChildSession(env)) {
    log.warn("settings_auth_denied_headless", { channel: "pidash_browser_ui", source });
    return {
      ok: false,
      reason: "forbidden",
      error: "Headless subagent and supervised peer sessions cannot mutate settings",
    };
  }
  const verified = verifySettingsRpcAuth(opts.proofToken, {
    action: opts.action ?? SETTINGS_RPC_ACTION_RUNTIME_SETTINGS_SET,
    binding: opts.binding,
    allowedChannels: ["pidash_browser_ui"],
    replayScope: opts.replayScope ?? "pidash-peer",
    secret: opts.secret,
    secretPath: opts.secretPath,
    homeDir: opts.homeDir,
  });
  if (!verified.ok) {
    log.warn("settings_auth_denied_pidash_browser", { source, error: verified.error });
    return { ok: false, reason: "forbidden", error: verified.error };
  }
  return { ok: true, proof: makeProof("pidash_browser_ui", source) };
}

/**
 * Unified `pi-ws-server` settings-mutation gate for ALL settings-mutating RPCs
 * (`machines.{add,remove,set_enabled,rotate_token,sync}`, `runtime.command` `settings-set`,
 * and any future settings RPC).
 *
 * Fails closed (`reason: "forbidden"`) for:
 * - remote machine peers and remote callers
 * - supervised COMS peers and subagent children
 * - unauthenticated loopback `/ws/client` or `/ws/peer` sockets (e.g. `node -e` scripts)
 * - missing, expired, wrong-action, wrong-channel, replayed, or invalid-HMAC proofs
 */
export function authorizeWsHubSettingsMutation(
  ctx: WsHubSettingsCallerContext,
  action: string,
  proofToken: unknown,
  opts: {
    binding: string;
    allowedChannels?: readonly SettingsRpcAuthChannel[];
    isCallerSessionRestricted?: (sessionId: string) => boolean;
    requireRegisteredSession?: (sessionId: string) => boolean;
    secret?: Buffer | string;
    secretPath?: string;
    homeDir?: string;
    replayScope?: string;
    now?: number;
    ttlMs?: number;
  },
): SettingsMutationAuthResult {
  if (ctx.remoteMachine || ctx.token?.remote === true) {
    log.warn("ws_hub_settings_auth_denied_remote_machine", {
      action,
      machine: ctx.remoteMachine?.alias ?? ctx.token?.machine ?? null,
    });
    return {
      ok: false,
      reason: "forbidden",
      error: `Remote machine peers are not authorized to run ${action}`,
    };
  }

  if (ctx.remoteCaller || ctx.isLoopback === false) {
    log.warn("ws_hub_settings_auth_denied_non_loopback", {
      action,
      callerRole: ctx.callerRole,
      remoteCaller: ctx.remoteCaller,
      isLoopback: ctx.isLoopback ?? null,
    });
    return {
      ok: false,
      reason: "forbidden",
      error: `Non-loopback callers are not authorized to run ${action}`,
    };
  }

  if (ctx.callerRole === "peer") {
    const sid = ctx.callerSessionId?.trim() ?? "";
    const restrictedSession = Boolean(sid && opts.isCallerSessionRestricted?.(sid));
    const missingRegistration = Boolean(
      opts.requireRegisteredSession && (!sid || !opts.requireRegisteredSession(sid)),
    );
    if (ctx.token || restrictedSession || missingRegistration) {
      log.warn("ws_hub_settings_auth_denied_peer", {
        action,
        callerSessionId: ctx.callerSessionId ?? null,
        hasToken: Boolean(ctx.token),
        restrictedSession,
        missingRegistration,
      });
      return {
        ok: false,
        reason: "forbidden",
        error: `Only registered local interactive TUI peers are authorized to run ${action}`,
      };
    }
  }

  const roleChannel: SettingsRpcAuthChannel =
    ctx.callerRole === "client" ? "pidash_browser_ui" : "interactive_tui";
  const allowedChannels: readonly SettingsRpcAuthChannel[] = opts.allowedChannels
    ? opts.allowedChannels.filter((c) => c === roleChannel)
    : [roleChannel];

  if (allowedChannels.length === 0) {
    log.warn("ws_hub_settings_auth_denied_role_channel", {
      action,
      callerRole: ctx.callerRole,
      roleChannel,
    });
    return {
      ok: false,
      reason: "forbidden",
      error: `Forbidden: caller role "${ctx.callerRole}" is not permitted to run ${action}`,
    };
  }

  const verified = verifySettingsRpcAuth(proofToken, {
    action,
    binding: opts.binding,
    allowedChannels,
    replayScope: opts.replayScope ?? "ws-hub",
    secret: opts.secret,
    secretPath: opts.secretPath,
    homeDir: opts.homeDir,
    now: opts.now,
    ttlMs: opts.ttlMs,
  });
  if (!verified.ok) {
    log.warn("ws_hub_settings_auth_denied_proof", {
      action,
      callerRole: ctx.callerRole,
      callerSessionId: ctx.callerSessionId ?? null,
      error: verified.error,
    });
    return {
      ok: false,
      reason: "forbidden",
      error: `Forbidden: ${action} requires verified settings authorization (${verified.error})`,
    };
  }

  return {
    ok: true,
    proof: makeProof("ws_hub_authorized", `ws-hub:${verified.channel}:${action}`),
  };
}

function candidateSettingsFileForDenial(scope: SettingsScope, cwd: string): string {
  try {
    return scope === "global"
      ? getGlobalSettingsPath({ migrate: false })
      : getSettingsPath(cwd, { migrate: false });
  } catch {
    return "";
  }
}

/**
 * Single authorized transactional settings-mutation entrypoint for ALL runtime writers.
 * Requires a non-forgeable `SettingsMutationProof` minted by this authority module,
 * enforces any `allowedKeys` scope on the proof, and fails closed in headless subagent
 * and supervised COMS peer sessions.
 */
export function mutateSettingsTransaction(
  proof: SettingsMutationProof,
  cwd: string,
  scope: SettingsScope,
  mutations: readonly SettingMutation[],
  options: { dedupeBackup?: boolean; expectedFilePath?: string; expectedRealPath?: string } = {},
): UpdateSettingResult {
  if (!isValidSettingsMutationProof(proof)) {
    log.warn("settings_mutation_rejected_invalid_proof", {
      scope,
      keys: mutations.map((m) => m.key),
    });
    return {
      ok: false,
      reason: "forbidden",
      file: candidateSettingsFileForDenial(scope, cwd),
      error: "Forbidden: settings mutation requires a verified SettingsMutationProof",
    };
  }
  if (isHeadlessChildSession()) {
    log.warn("settings_mutation_rejected_headless_child", {
      scope,
      keys: mutations.map((m) => m.key),
      channel: proof.channel,
      source: proof.source,
    });
    return {
      ok: false,
      reason: "forbidden",
      file: candidateSettingsFileForDenial(scope, cwd),
      error: "Forbidden: headless subagent and supervised peer sessions cannot mutate settings",
    };
  }
  if (proof.allowedKeys) {
    let disallowedKey: string | undefined;
    for (const m of mutations) {
      if (!proof.allowedKeys.includes(m.key)) {
        disallowedKey = m.key;
        break;
      }
      if (m.pairedModelKey !== undefined && !proof.allowedKeys.includes(m.pairedModelKey)) {
        disallowedKey = m.pairedModelKey;
        break;
      }
    }
    if (disallowedKey !== undefined) {
      log.warn("settings_mutation_rejected_key_scope", {
        scope,
        key: disallowedKey,
        allowedKeys: proof.allowedKeys,
        channel: proof.channel,
        source: proof.source,
      });
      return {
        ok: false,
        reason: "forbidden",
        file: candidateSettingsFileForDenial(scope, cwd),
        error: `Forbidden: authorization proof for "${proof.source}" is not permitted to mutate "${disallowedKey}"`,
      };
    }
  }
  log.debug("settings_mutation_authorized", {
    scope,
    keys: mutations.map((m) => m.key),
    channel: proof.channel,
    source: proof.source,
  });
  return boundUpdateSettingsTransaction(cwd, scope, mutations, options);
}

/**
 * Single authorized single-key settings-mutation entrypoint for ALL runtime writers.
 * Passing `undefined` or `null` deletes the key from `scope`'s settings file.
 */
export function mutateSetting(
  proof: SettingsMutationProof,
  cwd: string,
  scope: SettingsScope,
  key: string,
  value: unknown,
  options: UpdateSettingOptions = {},
): UpdateSettingResult {
  return mutateSettingsTransaction(
    proof,
    cwd,
    scope,
    [{ key, value, expected: options.expected }],
    { dedupeBackup: options.dedupeBackup },
  );
}

/**
 * Authorized raw settings-file writer for low-level persistence tests only.
 * Forbidden in runtime code by `scripts/check-architecture.mjs`.
 */
export function writeAuthorizedSettingsFile(
  proof: SettingsMutationProof,
  filePath: string,
  data: Record<string, unknown>,
  options: { dedupeBackup?: boolean; changedKey?: string; scope?: SettingsScope; cwd?: string; lockHeld?: boolean } = {},
): void {
  if (!isValidSettingsMutationProof(proof)) {
    log.warn("settings_raw_write_rejected_invalid_proof", { filePath });
    throw new Error("Forbidden: writeAuthorizedSettingsFile requires a verified SettingsMutationProof");
  }
  if (isHeadlessChildSession()) {
    log.warn("settings_raw_write_rejected_headless_child", { filePath, channel: proof.channel });
    throw new Error("Forbidden: headless subagent and supervised peer sessions cannot write settings");
  }
  boundWriteSettingsFile(filePath, data, options);
}
