/**
 * Authenticated, bounded HTTP voice-note transcription route for PiDash (#1844).
 *
 * Exposes `POST /api/voice/transcribe` reusing the shared opt-in multi-provider
 * STT engine (`extensions/pidash/discord-voice.ts`) and `~/.pi/discord.env`
 * `${VAR}` expansion (`loadMergedDiscordEnv`) with ZERO ambient OS key fallback.
 *
 * Security invariants:
 * - Strictly loopback-only (`isLoopbackBindAddress(remoteAddress)`) regardless of
 *   `pidash_bind`, matching PiDash's localhost boundary for browser mutations and
 *   supervised peer access (PiDash has no browser login on LAN binds).
 * - Requires an ephemeral per-WebSocket session token (`X-Pidash-Voice-Token`)
 *   issued over `/ws/browser` and verified with `crypto.timingSafeEqual` against
 *   the caller's active WebSocket session + remote address.
 * - Anti-DNS-rebinding loopback `Host`, loopback `Origin`, non-`cross-site`
 *   `Sec-Fetch-Site`, and strict `POST`-only (`405` on all other methods).
 * - Strict MIME allowlist (`audio/webm`, `audio/ogg`, `audio/mp4`), required
 *   `X-Voice-Duration-Sec` header + server-side container duration inspection,
 *   bounded upload timeout (`408`), incremental streaming byte cap (`413` + close),
 *   and concurrency bound (`429`).
 * - Strictly sanitized error responses (never leaks API keys, provider response
 *   bodies, URLs, or local paths).
 */

import * as crypto from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as os from "node:os";
import {
  DEFAULT_BIND_ADDRESS,
  isLoopbackBindAddress,
  isLoopbackOrigin,
  isValidDaemonHostHeader,
  normalizeIpAddress,
} from "../shared/lan-host.ts";
import { MAX_AUDIO_BYTES } from "../shared/chat/chat-attachments.ts";
import { createLogger } from "../shared/logger.ts";
import { loadMergedDiscordEnv } from "./discord-config.ts";
import {
  extractAudioDurationSec,
  MAX_VOICE_DURATION_SEC,
  resolveVoiceSttConfig,
  sanitizeVoiceSttError,
  transcribeVoiceAudio,
  validateBrowserVoiceUpload,
  VOICE_DURATION_FLUSH_GRACE_SEC,
  type DiscordVoiceSttConfig,
  type ExecFileRunner,
} from "./discord-voice.ts";

const log = createLogger("pidash-voice-route");

export const VOICE_TRANSCRIBE_ROUTE = "/api/voice/transcribe";
export const VOICE_TOKEN_HEADER = "x-pidash-voice-token";
export const MAX_CONCURRENT_VOICE_TRANSCRIPTIONS = 4;
export const DEFAULT_VOICE_UPLOAD_TIMEOUT_MS = 15_000;

export interface VoiceSessionTokenStore {
  issue: (ws: object, remoteAddress: string | undefined | null) => string | null;
  getToken: (ws: object) => string | null;
  revoke: (ws: object) => void;
  verify: (token: string | undefined, remoteAddress: string | undefined | null) => boolean;
}

const TOKEN_HEX_RE = /^[0-9a-f]{64}$/;

/**
 * Per-browser-WebSocket ephemeral token registry for `POST /api/voice/transcribe`.
 * Only issues tokens to loopback browser connections and revokes them on disconnect.
 */
export function createVoiceSessionTokenStore(): VoiceSessionTokenStore {
  const entries = new Map<object, { token: Buffer; tokenHex: string; remoteIp: string }>();

  return {
    issue(ws, remoteAddress) {
      if (!isLoopbackBindAddress(remoteAddress)) return null;
      const existing = entries.get(ws);
      if (existing) return existing.tokenHex;
      const token = crypto.randomBytes(32);
      const tokenHex = token.toString("hex");
      const remoteIp = normalizeIpAddress(remoteAddress);
      entries.set(ws, { token, tokenHex, remoteIp });
      return tokenHex;
    },
    getToken(ws) {
      return entries.get(ws)?.tokenHex ?? null;
    },
    revoke(ws) {
      entries.delete(ws);
    },
    verify(rawToken, remoteAddress) {
      if (typeof rawToken !== "string" || !TOKEN_HEX_RE.test(rawToken)) return false;
      if (!isLoopbackBindAddress(remoteAddress)) return false;
      const callerIp = normalizeIpAddress(remoteAddress);
      const provided = Buffer.from(rawToken, "hex");
      for (const entry of entries.values()) {
        if (entry.remoteIp !== callerIp) continue;
        if (entry.token.length === provided.length && crypto.timingSafeEqual(entry.token, provided)) {
          return true;
        }
      }
      return false;
    },
  };
}

export interface VoiceTranscribeRouteDeps {
  getPort: () => number;
  getBind?: () => string;
  verifyToken: (token: string | undefined, remoteAddress: string | undefined | null) => boolean;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  resolveConfig?: () => DiscordVoiceSttConfig;
  transcribeImpl?: typeof transcribeVoiceAudio;
  fetchImpl?: typeof fetch;
  execFileImpl?: ExecFileRunner;
  tempDir?: string;
  maxAudioBytes?: number;
  maxDurationSec?: number;
  maxConcurrent?: number;
  uploadTimeoutMs?: number;
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(payload);
}

function parseRequiredDurationHeader(
  raw: string | string[] | undefined,
): { ok: true; durationSec: number } | { ok: false; error: string } {
  if (raw === undefined) {
    return { ok: false, error: "Missing X-Voice-Duration-Sec header." };
  }
  const text = (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? "";
  if (!text) {
    return { ok: false, error: "Missing X-Voice-Duration-Sec header." };
  }
  const parsed = Number(text);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return { ok: false, error: "Invalid recording duration." };
  }
  return { ok: true, durationSec: parsed };
}

function readRequestBodyBounded(
  req: IncomingMessage,
  maxBytes: number,
  timeoutMs: number,
): Promise<
  | { ok: true; buffer: Buffer }
  | { ok: false; code: "too-large" | "empty" | "aborted" | "timeout" }
> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const timer = setTimeout(() => {
      finish({ ok: false, code: "timeout" });
    }, timeoutMs);

    const finish = (
      result:
        | { ok: true; buffer: Buffer }
        | { ok: false; code: "too-large" | "empty" | "aborted" | "timeout" },
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
      req.off("close", onClose);
      resolve(result);
    };

    const onData = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        if (typeof req.pause === "function") req.pause();
        finish({ ok: false, code: "too-large" });
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (total === 0) {
        finish({ ok: false, code: "empty" });
        return;
      }
      finish({ ok: true, buffer: Buffer.concat(chunks, total) });
    };

    const onError = () => finish({ ok: false, code: "aborted" });
    const onAborted = () => finish({ ok: false, code: "aborted" });
    const onClose = () => {
      if (!req.complete) finish({ ok: false, code: "aborted" });
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
    req.on("close", onClose);
  });
}

function safelyDestroyRequest(req: IncomingMessage): void {
  try {
    if (typeof req.destroy === "function") req.destroy();
  } catch {
    // ignore destroy errors on mock/closed streams
  }
}

export function createVoiceTranscribeRouter(deps: VoiceTranscribeRouteDeps) {
  let inFlight = 0;
  const maxAudioBytes = deps.maxAudioBytes ?? MAX_AUDIO_BYTES;
  const maxDurationSec = deps.maxDurationSec ?? MAX_VOICE_DURATION_SEC;
  const maxConcurrent = deps.maxConcurrent ?? MAX_CONCURRENT_VOICE_TRANSCRIPTIONS;
  const uploadTimeoutMs = deps.uploadTimeoutMs ?? DEFAULT_VOICE_UPLOAD_TIMEOUT_MS;

  return function handleVoiceTranscribeRoute(
    url: URL,
    req: IncomingMessage,
    res: ServerResponse,
  ): boolean {
    if (url.pathname !== VOICE_TRANSCRIBE_ROUTE) return false;

    const remoteAddress = req.socket?.remoteAddress;
    if (!isLoopbackBindAddress(remoteAddress)) {
      log.warn("rejected non-loopback voice transcribe request", {
        remoteAddress: remoteAddress ?? "unknown",
      });
      sendJson(res, 403, { ok: false, error: "Forbidden: voice transcription is restricted to localhost clients" });
      return true;
    }

    const hostHeader = req.headers.host;
    if (hostHeader !== undefined && !isValidDaemonHostHeader(hostHeader, DEFAULT_BIND_ADDRESS)) {
      log.warn("rejected invalid Host header on voice transcribe request", {
        host: hostHeader,
      });
      sendJson(res, 403, { ok: false, error: "Forbidden: non-loopback Host header rejected" });
      return true;
    }

    const originHeader = req.headers.origin;
    if (typeof originHeader === "string" && originHeader.length > 0 && !isLoopbackOrigin(originHeader)) {
      log.warn("rejected non-loopback Origin header on voice transcribe request", {
        origin: originHeader,
      });
      sendJson(res, 403, { ok: false, error: "Forbidden: non-loopback Origin header rejected" });
      return true;
    }

    const fetchSiteHeader = req.headers["sec-fetch-site"];
    const fetchSite = (Array.isArray(fetchSiteHeader) ? fetchSiteHeader[0] : fetchSiteHeader)
      ?.trim()
      .toLowerCase();
    if (fetchSite === "cross-site") {
      log.warn("rejected cross-site voice transcribe request", { fetchSite });
      sendJson(res, 403, { ok: false, error: "Forbidden: cross-site request rejected" });
      return true;
    }

    const allowedOrigin =
      typeof originHeader === "string" && originHeader.length > 0 && isLoopbackOrigin(originHeader)
        ? originHeader
        : `http://127.0.0.1:${deps.getPort()}`;
    res.setHeader("Access-Control-Allow-Origin", allowedOrigin);
    res.setHeader("Access-Control-Allow-Methods", "POST");
    res.setHeader("Cache-Control", "no-store");

    if (req.method !== "POST") {
      log.debug("rejected non-POST voice transcribe request", { method: req.method });
      sendJson(
        res,
        405,
        { ok: false, error: "Method Not Allowed: only POST is supported" },
        { Allow: "POST" },
      );
      return true;
    }

    const rawTokenHeader = req.headers[VOICE_TOKEN_HEADER];
    const providedToken = (Array.isArray(rawTokenHeader) ? rawTokenHeader[0] : rawTokenHeader)?.trim();
    if (!deps.verifyToken(providedToken, remoteAddress)) {
      log.warn("rejected unauthenticated voice transcribe request");
      sendJson(res, 401, { ok: false, error: "Unauthorized: valid PiDash session token required." });
      return true;
    }

    const env = deps.env ?? process.env;
    const home = deps.homeDir ?? env.HOME ?? os.homedir();
    const config = deps.resolveConfig
      ? deps.resolveConfig()
      : resolveVoiceSttConfig(loadMergedDiscordEnv(env, home));

    if (config.backend === null) {
      const mapped = sanitizeVoiceSttError(
        {
          ok: false,
          code: config.configError ? "invalid-config" : "unconfigured",
          error: config.configError ?? "",
        },
        { remoteCaller: false },
      );
      log.debug("voice transcribe rejected: STT unconfigured or invalid", {
        hasConfigError: Boolean(config.configError),
      });
      sendJson(res, mapped.status, { ok: false, error: mapped.error });
      return true;
    }

    const durationHeader = parseRequiredDurationHeader(req.headers["x-voice-duration-sec"]);
    if (!durationHeader.ok) {
      sendJson(res, 400, { ok: false, error: durationHeader.error });
      return true;
    }

    const contentTypeHeader = req.headers["content-type"];
    const contentType = Array.isArray(contentTypeHeader) ? contentTypeHeader[0] : contentTypeHeader;

    const declaredLengthHeader = req.headers["content-length"];
    let declaredSizeBytes: number | undefined;
    if (declaredLengthHeader !== undefined) {
      const rawLen = (Array.isArray(declaredLengthHeader) ? declaredLengthHeader[0] : declaredLengthHeader)?.trim() ?? "";
      if (rawLen !== "") {
        if (!/^\d+$/.test(rawLen)) {
          sendJson(res, 400, { ok: false, error: "Invalid Content-Length header." });
          return true;
        }
        declaredSizeBytes = Number(rawLen);
      }
    }

    const preCheck = validateBrowserVoiceUpload({
      contentType,
      durationSec: durationHeader.durationSec,
      sizeBytes: declaredSizeBytes,
      maxAudioBytes,
      maxDurationSec,
    });
    if (!preCheck.ok) {
      log.debug("voice transcribe pre-validation rejected", {
        code: preCheck.code,
        status: preCheck.status,
      });
      sendJson(res, preCheck.status, { ok: false, error: preCheck.error });
      return true;
    }

    if (inFlight >= maxConcurrent) {
      log.warn("voice transcribe concurrency limit reached", { inFlight, maxConcurrent });
      sendJson(res, 429, {
        ok: false,
        error: "Too many voice transcriptions in progress. Please try again shortly.",
      });
      return true;
    }

    inFlight += 1;
    const transcribe = deps.transcribeImpl ?? transcribeVoiceAudio;

    void (async () => {
      try {
        const body = await readRequestBodyBounded(req, maxAudioBytes, uploadTimeoutMs);
        if (!body.ok) {
          if (body.code === "too-large") {
            sendJson(
              res,
              413,
              {
                ok: false,
                error: `Audio recording exceeds the ${(maxAudioBytes / (1024 * 1024)).toFixed(1)}MB limit.`,
              },
              { Connection: "close" },
            );
            safelyDestroyRequest(req);
            return;
          }
          if (body.code === "timeout") {
            log.warn("voice transcribe upload timed out", { uploadTimeoutMs });
            sendJson(
              res,
              408,
              { ok: false, error: "Audio upload timed out." },
              { Connection: "close" },
            );
            safelyDestroyRequest(req);
            return;
          }
          if (body.code === "empty") {
            sendJson(res, 400, { ok: false, error: "Audio recording is empty." });
            return;
          }
          sendJson(res, 400, { ok: false, error: "Audio upload was interrupted." });
          return;
        }

        const measuredDurationSec = extractAudioDurationSec(body.buffer, preCheck.mimeType);
        if (
          measuredDurationSec !== null &&
          measuredDurationSec > maxDurationSec + VOICE_DURATION_FLUSH_GRACE_SEC
        ) {
          log.warn("voice transcribe rejected: container duration exceeds limit", {
            measuredDurationSec: Math.round(measuredDurationSec),
            maxDurationSec,
          });
          sendJson(res, 400, {
            ok: false,
            error: `Audio recording exceeds the ${maxDurationSec}s duration limit.`,
          });
          return;
        }

        const result = await transcribe(
          {
            audio: body.buffer,
            filename: preCheck.filename,
            contentType: preCheck.mimeType,
          },
          {
            config,
            fetchImpl: deps.fetchImpl,
            execFileImpl: deps.execFileImpl,
            tempDir: deps.tempDir,
          },
        );

        if (!result.ok) {
          const sanitized = sanitizeVoiceSttError(result, { remoteCaller: false });
          log.warn("voice transcription failed", {
            code: result.code,
            status: sanitized.status,
          });
          sendJson(res, sanitized.status, { ok: false, error: sanitized.error });
          return;
        }

        log.info("browser voice note transcribed", {
          bytes: body.buffer.length,
          mimeType: preCheck.mimeType,
          backend: result.backend,
          transcriptChars: result.transcript.length,
        });
        sendJson(res, 200, { ok: true, transcript: result.transcript });
      } catch (error) {
        log.error("unexpected voice transcribe route error", { error: String(error) });
        sendJson(res, 500, { ok: false, error: "Voice transcription failed. Please try again." });
      } finally {
        inFlight = Math.max(0, inFlight - 1);
      }
    })();

    return true;
  };
}
