/**
 * Authenticated, bounded HTTP voice-note transcription route for PiDash (#1844).
 *
 * Exposes `POST /api/voice/transcribe` reusing the shared opt-in multi-provider
 * STT engine (`extensions/pidash/discord-voice.ts`) and `~/.pi/discord.env`
 * `${VAR}` expansion (`loadMergedDiscordEnv`) with ZERO ambient OS key fallback.
 *
 * Security invariants:
 * - Same loopback/LAN, anti-DNS-rebinding `Host`, and cross-origin `Origin` /
 *   `Sec-Fetch-Site` guards as `/api/*` and PiDash browser operations.
 * - Strict `POST`-only (405 on all other methods).
 * - Strict MIME allowlist (`audio/webm`, `audio/ogg`, `audio/mp4`), bounded
 *   duration (`X-Voice-Duration-Sec <= 300`), incremental streaming byte cap
 *   (`<= MAX_AUDIO_BYTES`), and concurrency bound.
 * - Strictly sanitized error responses (never leaks API keys, provider response
 *   bodies, URLs, or local paths).
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import * as os from "node:os";
import {
  DEFAULT_BIND_ADDRESS,
  isAllowedDaemonOrigin,
  isLoopbackBindAddress,
  isLoopbackOrigin,
  isValidDaemonHostHeader,
  parseBindAddress,
} from "../shared/lan-host.ts";
import { MAX_AUDIO_BYTES } from "../shared/chat/chat-attachments.ts";
import { createLogger } from "../shared/logger.ts";
import { loadMergedDiscordEnv } from "./discord-config.ts";
import {
  MAX_VOICE_DURATION_SEC,
  resolveVoiceSttConfig,
  sanitizeVoiceSttError,
  transcribeVoiceAudio,
  validateBrowserVoiceUpload,
  type DiscordVoiceSttConfig,
  type ExecFileRunner,
} from "./discord-voice.ts";

const log = createLogger("pidash-voice-route");

export const VOICE_TRANSCRIBE_ROUTE = "/api/voice/transcribe";
export const MAX_CONCURRENT_VOICE_TRANSCRIPTIONS = 4;

export interface VoiceTranscribeRouteDeps {
  getPort: () => number;
  getBind?: () => string;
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

function parseDurationHeader(raw: string | string[] | undefined): { ok: true; durationSec?: number } | { ok: false } {
  if (raw === undefined) return { ok: true };
  const text = (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? "";
  if (!text) return { ok: true };
  const parsed = Number(text);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return { ok: false };
  }
  return { ok: true, durationSec: parsed };
}

function readRequestBodyBounded(
  req: IncomingMessage,
  maxBytes: number,
): Promise<
  | { ok: true; buffer: Buffer }
  | { ok: false; code: "too-large" | "empty" | "aborted" }
> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const finish = (
      result: { ok: true; buffer: Buffer } | { ok: false; code: "too-large" | "empty" | "aborted" },
    ) => {
      if (settled) return;
      settled = true;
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
        req.pause();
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

export function createVoiceTranscribeRouter(deps: VoiceTranscribeRouteDeps) {
  let inFlight = 0;
  const maxAudioBytes = deps.maxAudioBytes ?? MAX_AUDIO_BYTES;
  const maxDurationSec = deps.maxDurationSec ?? MAX_VOICE_DURATION_SEC;
  const maxConcurrent = deps.maxConcurrent ?? MAX_CONCURRENT_VOICE_TRANSCRIPTIONS;

  return function handleVoiceTranscribeRoute(
    url: URL,
    req: IncomingMessage,
    res: ServerResponse,
  ): boolean {
    if (url.pathname !== VOICE_TRANSCRIBE_ROUTE) return false;

    const listenAddress = parseBindAddress(deps.getBind?.()) ?? DEFAULT_BIND_ADDRESS;
    const loopbackOnly = isLoopbackBindAddress(listenAddress);
    const remoteAddress = req.socket?.remoteAddress;
    const remoteIsLoopback = isLoopbackBindAddress(remoteAddress);

    if (loopbackOnly && !remoteIsLoopback) {
      log.warn("rejected non-loopback voice transcribe request", {
        remoteAddress: remoteAddress ?? "unknown",
      });
      sendJson(res, 403, { ok: false, error: "Forbidden: endpoint is restricted to loopback clients" });
      return true;
    }

    const hostHeader = req.headers.host;
    if (hostHeader !== undefined && !isValidDaemonHostHeader(hostHeader, listenAddress)) {
      log.warn("rejected invalid Host header on voice transcribe request", {
        host: hostHeader,
        listenAddress,
      });
      sendJson(res, 403, {
        ok: false,
        error: loopbackOnly
          ? "Forbidden: non-loopback Host header rejected"
          : "Forbidden: invalid Host header rejected",
      });
      return true;
    }

    const originHeader = req.headers.origin;
    const isRemoteLoopbackOrigin =
      typeof originHeader === "string" &&
      originHeader.length > 0 &&
      !remoteIsLoopback &&
      isLoopbackOrigin(originHeader);
    if (
      typeof originHeader === "string" &&
      originHeader.length > 0 &&
      (isRemoteLoopbackOrigin || !isAllowedDaemonOrigin(originHeader, hostHeader, listenAddress))
    ) {
      log.warn("rejected invalid Origin header on voice transcribe request", {
        origin: originHeader,
        host: hostHeader ?? "missing",
        listenAddress,
      });
      sendJson(res, 403, {
        ok: false,
        error: loopbackOnly
          ? "Forbidden: non-loopback Origin header rejected"
          : "Forbidden: cross-origin Origin header rejected",
      });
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
      typeof originHeader === "string" &&
      originHeader.length > 0 &&
      !isRemoteLoopbackOrigin &&
      isAllowedDaemonOrigin(originHeader, hostHeader, listenAddress)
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

    const remoteCaller = !remoteIsLoopback;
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
        { remoteCaller },
      );
      log.debug("voice transcribe rejected: STT unconfigured or invalid", {
        hasConfigError: Boolean(config.configError),
        remoteCaller,
      });
      sendJson(res, mapped.status, { ok: false, error: mapped.error });
      return true;
    }

    const durationHeader = parseDurationHeader(req.headers["x-voice-duration-sec"]);
    if (!durationHeader.ok) {
      sendJson(res, 400, { ok: false, error: "Invalid recording duration." });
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
        const body = await readRequestBodyBounded(req, maxAudioBytes);
        if (!body.ok) {
          if (body.code === "too-large") {
            sendJson(res, 413, {
              ok: false,
              error: `Audio recording exceeds the ${(maxAudioBytes / (1024 * 1024)).toFixed(1)}MB limit.`,
            });
            return;
          }
          if (body.code === "empty") {
            sendJson(res, 400, { ok: false, error: "Audio recording is empty." });
            return;
          }
          sendJson(res, 400, { ok: false, error: "Audio upload was interrupted." });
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
          const sanitized = sanitizeVoiceSttError(result, { remoteCaller });
          log.warn("voice transcription failed", {
            code: result.code,
            status: sanitized.status,
            remoteCaller,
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
