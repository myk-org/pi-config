/**
 * Bearer token authentication store for `pi-ws-server`.
 *
 * Stores only SHA-256 digests of minted tokens and verifies using constant-time
 * `crypto.timingSafeEqual`. Raw tokens are returned once from `mint()` and never
 * retained or logged.
 */

import * as crypto from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { WsHubRole } from "../../extensions/shared/ws-hub-protocol.ts";
import { createLogger } from "../../extensions/shared/logger.ts";

const log = createLogger("pi-ws-auth");

export interface WsHubTokenMintOptions {
  role: WsHubRole;
  label?: string;
  sessionId?: string;
  machine?: string;
  ttlMs?: number;
}

export interface WsHubTokenMetadata {
  tokenId: string;
  role: WsHubRole;
  label?: string;
  sessionId?: string;
  machine?: string;
  createdAt: string;
  expiresAt?: string;
}

export interface WsHubMintedToken extends WsHubTokenMetadata {
  token: string;
}

interface StoredTokenRecord {
  meta: WsHubTokenMetadata;
  hashDigest: Buffer;
  expiresAtMs: number | null;
}

function sha256Digest(raw: string): Buffer {
  return crypto.createHash("sha256").update(raw, "utf8").digest();
}

export class WsHubTokenStore {
  private readonly records = new Map<string, StoredTokenRecord>();
  private readonly now: () => number;

  constructor(opts: { now?: () => number } = {}) {
    this.now = opts.now ?? Date.now;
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
      createdAt,
      ...(expiresAt ? { expiresAt } : {}),
    };

    this.records.set(tokenId, {
      meta,
      hashDigest: sha256Digest(rawToken),
      expiresAtMs,
    });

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

    for (const id of expiredIds) {
      this.records.delete(id);
    }

    if (!matched) return null;
    if (requiredRole && matched.meta.role !== requiredRole) return null;
    return { ...matched.meta };
  }

  revoke(tokenId: string): boolean {
    const existed = this.records.delete(tokenId);
    if (existed) {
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
      log.info("ws_hub_tokens_revoked_by_session", { sessionId, count });
    }
    return count;
  }

  list(): WsHubTokenMetadata[] {
    const nowMs = this.now();
    const out: WsHubTokenMetadata[] = [];
    for (const [tokenId, record] of this.records) {
      if (record.expiresAtMs !== null && nowMs >= record.expiresAtMs) {
        this.records.delete(tokenId);
        continue;
      }
      out.push({ ...record.meta });
    }
    return out;
  }
}

/** Extract a bearer token strictly from `Authorization: Bearer <token>`. */
export function extractBearerToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (typeof header !== "string") return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1] : null;
}
