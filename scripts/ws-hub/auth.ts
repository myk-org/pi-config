/**
 * Bearer token authentication store for `pi-ws-server`.
 *
 * Stores only SHA-256 digests of minted tokens and verifies using constant-time
 * `crypto.timingSafeEqual`. Raw tokens are returned once from `mint()` and never
 * retained, persisted, or logged.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import type { IncomingMessage } from "node:http";
import * as path from "node:path";
import type { WsHubRole } from "../../extensions/shared/ws-hub-protocol.ts";
import { createLogger } from "../../extensions/shared/logger.ts";

const log = createLogger("pi-ws-auth");

const STORE_VERSION = 1;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

export interface WsHubTokenStoreOptions {
  now?: () => number;
  /** Optional path to persist SHA-256 token digests atomically across daemon restarts. */
  storePath?: string | null;
}

export interface WsHubTokenMintOptions {
  role: WsHubRole;
  label?: string;
  sessionId?: string;
  machine?: string;
  remote?: boolean;
  originMachine?: string;
  ttlMs?: number;
}

export interface WsHubTokenMetadata {
  tokenId: string;
  role: WsHubRole;
  label?: string;
  sessionId?: string;
  machine?: string;
  remote?: boolean;
  /** The connected machine that started this peer. Set by the hub, never by the caller. */
  originMachine?: string;
  createdAt: string;
  expiresAt?: string;
}

/**
 * True for a machine that connected with the hub token or with its own machine token. Such a machine is trusted.
 * A token made for one peer is not: the hub gives those random ids, so it cannot pass for one of these.
 */
export function isConnectedMachineToken(token: WsHubTokenMetadata | null | undefined): boolean {
  return token?.tokenId === "static-hub-token" || token?.tokenId.startsWith("machine:") === true;
}

/** A peer that a connected machine started. It gets the same redacted data as other remote peers. */
export function isPeerOfOtherMachine(token: WsHubTokenMetadata | null | undefined): boolean {
  return Boolean(token?.originMachine);
}

export interface WsHubMintedToken extends WsHubTokenMetadata {
  token: string;
}

interface StoredTokenRecord {
  meta: WsHubTokenMetadata;
  hashDigest: Buffer;
  expiresAtMs: number | null;
}

interface PersistedTokenEntry {
  id: string;
  hashHex: string;
  scope: WsHubRole;
  sessionId?: string;
  label?: string;
  machine?: string;
  remote?: boolean;
  originMachine?: string;
  createdAt: string;
  expiresAt: string | null;
}

interface PersistedTokenFile {
  version: 1;
  tokens: PersistedTokenEntry[];
}

function sha256Digest(raw: string): Buffer {
  return crypto.createHash("sha256").update(raw, "utf8").digest();
}

function isValidRole(value: unknown): value is WsHubRole {
  return value === "peer" || value === "client";
}

export class WsHubTokenStore {
  private readonly records = new Map<string, StoredTokenRecord>();
  private readonly now: () => number;
  private readonly storePath: string | null;

  constructor(opts: WsHubTokenStoreOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.storePath = typeof opts.storePath === "string" && opts.storePath.trim() ? opts.storePath.trim() : null;
    if (this.storePath) {
      this.loadFromDisk();
    }
  }

  private loadFromDisk(): void {
    if (!this.storePath) return;
    let raw: string;
    try {
      raw = fs.readFileSync(this.storePath, "utf8");
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return;
      log.warn("ws_hub_token_store_load_failed", {
        storePath: this.storePath,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err: unknown) {
      log.warn("ws_hub_token_store_malformed_json", {
        storePath: this.storePath,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      (parsed as Record<string, unknown>).version !== STORE_VERSION ||
      !Array.isArray((parsed as Record<string, unknown>).tokens)
    ) {
      log.warn("ws_hub_token_store_invalid_schema", { storePath: this.storePath });
      return;
    }

    const nowMs = this.now();
    let prunedExpired = false;

    for (const item of (parsed as { tokens: unknown[] }).tokens) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const entry = item as Record<string, unknown>;
      if (
        typeof entry.id !== "string" ||
        entry.id.length === 0 ||
        typeof entry.hashHex !== "string" ||
        !SHA256_HEX_RE.test(entry.hashHex) ||
        !isValidRole(entry.scope) ||
        typeof entry.createdAt !== "string" ||
        entry.createdAt.length === 0
      ) {
        continue;
      }

      let expiresAtMs: number | null = null;
      let expiresAt: string | undefined;
      if (entry.expiresAt !== null && entry.expiresAt !== undefined) {
        if (typeof entry.expiresAt !== "string") continue;
        const parsedMs = Date.parse(entry.expiresAt);
        if (!Number.isFinite(parsedMs)) continue;
        if (nowMs >= parsedMs) {
          prunedExpired = true;
          continue;
        }
        expiresAtMs = parsedMs;
        expiresAt = entry.expiresAt;
      }

      const meta: WsHubTokenMetadata = {
        tokenId: entry.id,
        role: entry.scope,
        ...(typeof entry.label === "string" && entry.label ? { label: entry.label } : {}),
        ...(typeof entry.sessionId === "string" && entry.sessionId ? { sessionId: entry.sessionId } : {}),
        ...(typeof entry.machine === "string" && entry.machine ? { machine: entry.machine } : {}),
        ...(entry.remote === true ? { remote: true } : {}),
        ...(typeof entry.originMachine === "string" && entry.originMachine ? { originMachine: entry.originMachine } : {}),
        createdAt: entry.createdAt,
        ...(expiresAt ? { expiresAt } : {}),
      };

      this.records.set(entry.id, {
        meta,
        hashDigest: Buffer.from(entry.hashHex, "hex"),
        expiresAtMs,
      });
    }

    if (prunedExpired) {
      this.persistToDisk();
    }
  }

  private persistToDisk(): void {
    if (!this.storePath) return;
    const nowMs = this.now();
    const tokens: PersistedTokenEntry[] = [];
    for (const [tokenId, record] of this.records) {
      if (record.expiresAtMs !== null && nowMs >= record.expiresAtMs) {
        this.records.delete(tokenId);
        continue;
      }
      tokens.push({
        id: record.meta.tokenId,
        hashHex: record.hashDigest.toString("hex"),
        scope: record.meta.role,
        ...(record.meta.sessionId ? { sessionId: record.meta.sessionId } : {}),
        ...(record.meta.label ? { label: record.meta.label } : {}),
        ...(record.meta.machine ? { machine: record.meta.machine } : {}),
        ...(record.meta.remote === true ? { remote: true } : {}),
        ...(record.meta.originMachine ? { originMachine: record.meta.originMachine } : {}),
        createdAt: record.meta.createdAt,
        expiresAt: record.meta.expiresAt ?? null,
      });
    }

    const payload: PersistedTokenFile = { version: STORE_VERSION, tokens };
    const parentDir = path.dirname(this.storePath);
    const tmpPath = `${this.storePath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;

    try {
      fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      fs.chmodSync(tmpPath, 0o600);
      fs.renameSync(tmpPath, this.storePath);
    } catch (err: unknown) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        /* best-effort */
      }
      log.warn("ws_hub_token_store_persist_failed", {
        storePath: this.storePath,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  mint(opts: WsHubTokenMintOptions): WsHubMintedToken {
    const tokenId = `tok_${crypto.randomBytes(8).toString("hex")}`;
    const rawToken = `piws_${crypto.randomBytes(32).toString("base64url")}`;
    const nowMs = this.now();
    const createdAt = new Date(nowMs).toISOString();
    const ttlMs =
      typeof opts.ttlMs === "number" && Number.isFinite(opts.ttlMs) && opts.ttlMs > 0
        ? Math.floor(opts.ttlMs)
        : null;
    const expiresAtMs = ttlMs !== null ? nowMs + ttlMs : null;
    const expiresAt = expiresAtMs !== null ? new Date(expiresAtMs).toISOString() : undefined;

    const meta: WsHubTokenMetadata = {
      tokenId,
      role: opts.role,
      ...(opts.label ? { label: opts.label } : {}),
      ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      ...(opts.machine ? { machine: opts.machine } : {}),
      ...(opts.remote === true ? { remote: true } : {}),
      ...(opts.originMachine ? { originMachine: opts.originMachine } : {}),
      createdAt,
      ...(expiresAt ? { expiresAt } : {}),
    };

    this.records.set(tokenId, {
      meta,
      hashDigest: sha256Digest(rawToken),
      expiresAtMs,
    });
    this.persistToDisk();

    log.info("ws_hub_token_minted", {
      tokenId,
      role: meta.role,
      ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
      ...(meta.expiresAt ? { expiresAt: meta.expiresAt } : {}),
    });

    return { ...meta, token: rawToken };
  }

  verify(rawToken: string, requiredRole?: WsHubRole): WsHubTokenMetadata | null {
    if (typeof rawToken !== "string" || rawToken.length === 0) return null;
    const candidateDigest = sha256Digest(rawToken);
    const nowMs = this.now();

    let matched: StoredTokenRecord | null = null;
    const expiredIds: string[] = [];

    for (const [tokenId, record] of this.records) {
      if (record.expiresAtMs !== null && nowMs >= record.expiresAtMs) {
        expiredIds.push(tokenId);
        continue;
      }
      if (
        record.hashDigest.length === candidateDigest.length &&
        crypto.timingSafeEqual(record.hashDigest, candidateDigest)
      ) {
        matched = record;
      }
    }

    if (expiredIds.length > 0) {
      for (const id of expiredIds) {
        this.records.delete(id);
      }
      this.persistToDisk();
    }

    if (!matched) return null;
    if (requiredRole && matched.meta.role !== requiredRole) return null;
    return { ...matched.meta };
  }

  revoke(tokenId: string): boolean {
    const existed = this.records.delete(tokenId);
    if (existed) {
      this.persistToDisk();
      log.info("ws_hub_token_revoked", { tokenId });
    }
    return existed;
  }

  revokeBySession(sessionId: string): number {
    let count = 0;
    for (const [tokenId, record] of this.records) {
      if (record.meta.sessionId === sessionId) {
        this.records.delete(tokenId);
        count++;
      }
    }
    if (count > 0) {
      this.persistToDisk();
      log.info("ws_hub_tokens_revoked_by_session", { sessionId, count });
    }
    return count;
  }

  revokeByMachine(machineAlias: string): number {
    let count = 0;
    for (const [tokenId, record] of this.records) {
      if (record.meta.remote === true && record.meta.machine === machineAlias) {
        this.records.delete(tokenId);
        count++;
      }
    }
    if (count > 0) {
      this.persistToDisk();
      log.info("ws_hub_tokens_revoked_by_machine", { machine: machineAlias, count });
    }
    return count;
  }

  revokeAllRemote(): number {
    let count = 0;
    for (const [tokenId, record] of this.records) {
      if (record.meta.remote === true) {
        this.records.delete(tokenId);
        count++;
      }
    }
    if (count > 0) {
      this.persistToDisk();
      log.info("ws_hub_tokens_revoked_all_remote", { count });
    }
    return count;
  }

  list(): WsHubTokenMetadata[] {
    const nowMs = this.now();
    const out: WsHubTokenMetadata[] = [];
    let pruned = false;
    for (const [tokenId, record] of this.records) {
      if (record.expiresAtMs !== null && nowMs >= record.expiresAtMs) {
        this.records.delete(tokenId);
        pruned = true;
        continue;
      }
      out.push({ ...record.meta });
    }
    if (pruned) {
      this.persistToDisk();
    }
    return out;
  }
}

export function createTokenStore(opts: WsHubTokenStoreOptions = {}): WsHubTokenStore {
  return new WsHubTokenStore(opts);
}

/** Extract a bearer token strictly from `Authorization: Bearer <token>`. */
export function extractBearerToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (typeof header !== "string") return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1] : null;
}
