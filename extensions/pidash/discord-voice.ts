/**
 * Provider-agnostic Discord Mobile voice message transcription (STT) (#1829).
 *
 * Strictly opt-in via explicit `DISCORD_VOICE_STT_*` variables (never reads
 * ambient `OPENAI_API_KEY`, `GEMINI_API_KEY`, or `GOOGLE_API_KEY` from the host
 * environment). Supports three backends:
 *   1. Native Google Gemini (`DISCORD_VOICE_STT_PROVIDER=gemini`, alias `google`):
 *      JSON `generateContent` with `x-goog-api-key` header (never in query string)
 *      and base64 `inlineData`, configurable `DISCORD_VOICE_STT_MODEL` (default
 *      `gemini-2.5-flash`, strictly validated against `/^[a-zA-Z0-9._-]+$/`).
 *   2. OpenAI-compatible Whisper HTTP multipart (`DISCORD_VOICE_STT_PROVIDER=openai`,
 *      aliases `http`/`whisper`), configurable `DISCORD_VOICE_STT_URL` and
 *      `DISCORD_VOICE_STT_MODEL` (default `whisper-1`).
 *   3. Local CLI fallback (`DISCORD_VOICE_STT_PROVIDER=cli` or explicit
 *      `DISCORD_VOICE_STT_CMD`), safely tokenized and run via `execFile` (never
 *      `sh -c`) with guaranteed temp-file cleanup.
 *
 * All HTTP backends enforce SSRF/HTTPS/no-redirect guards, fetch timeouts, and
 * incremental streaming response size caps. Public status never exposes API keys,
 * URLs, or raw CLI commands.
 */

import { execFile as nodeExecFile } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createLogger } from "../shared/logger.ts";
import { MAX_AUDIO_BYTES } from "../shared/chat/chat-attachments.ts";

const log = createLogger("pidash-discord-voice");

export const DEFAULT_VOICE_STT_URL = "https://api.openai.com/v1/audio/transcriptions";
export const DEFAULT_VOICE_STT_MODEL = "whisper-1";
export const DEFAULT_VOICE_STT_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/models";
export const DEFAULT_VOICE_STT_GEMINI_MODEL = "gemini-2.5-flash";
export const DEFAULT_VOICE_STT_TIMEOUT_MS = 60_000;
export const MAX_VOICE_STT_RESPONSE_BYTES = 256 * 1024;
export const MAX_VOICE_TRANSCRIPT_CHARS = 16_000;
export const MAX_VOICE_DURATION_SEC = 300;
export const VOICE_DURATION_FLUSH_GRACE_SEC = 5;
export const BROWSER_VOICE_MIME_TYPES = ["audio/webm", "audio/ogg", "audio/mp4"] as const;
export type BrowserVoiceMimeType = (typeof BROWSER_VOICE_MIME_TYPES)[number];
const BROWSER_VOICE_MIME_SET: ReadonlySet<string> = new Set(BROWSER_VOICE_MIME_TYPES);
const MAX_VOICE_MODEL_CHARS = 128;
const VOICE_ECHO_MAX_CHARS = 1850;

const GEMINI_MODEL_ID_RE = /^[a-zA-Z0-9._-]+$/;
const GEMINI_TRANSCRIBE_PROMPT =
  "Transcribe this audio voice message verbatim. Return only the spoken transcript text with no extra commentary.";

export const VOICE_STT_UNCONFIGURED_HINT = [
  "🎙️ Voice message transcription is not configured.",
  "To enable it, add one of the following to `~/.pi/discord.env` and run `/pidash restart` (ambient `OPENAI_API_KEY` / `GEMINI_API_KEY` are never read automatically):",
  "• **Google Gemini:** `DISCORD_VOICE_STT_PROVIDER=gemini`, `DISCORD_VOICE_STT_API_KEY=<key>`, and optional `DISCORD_VOICE_STT_MODEL=gemini-2.5-flash`",
  "• **OpenAI / Whisper HTTP:** `DISCORD_VOICE_STT_PROVIDER=openai`, `DISCORD_VOICE_STT_API_KEY=<key>`, and optional `DISCORD_VOICE_STT_URL` + `DISCORD_VOICE_STT_MODEL=whisper-1`",
  "• **Local CLI:** `DISCORD_VOICE_STT_PROVIDER=cli` and `DISCORD_VOICE_STT_CMD=whisper-cli -m /path/to/model.bin -f {file}`",
].join("\n");

export type VoiceSttBackend = "gemini" | "http" | "cli" | null;

export interface DiscordVoiceSttConfig {
  backend: VoiceSttBackend;
  url: string | null;
  apiKey: string | null;
  model: string | null;
  cmd: string[] | null;
  configError: string | null;
}

export interface VoiceSttPublicStatus {
  voiceSttConfigured: boolean;
  voiceSttBackend: VoiceSttBackend;
  voiceSttModel: string | null;
}

export type VoiceTranscriptionResult =
  | { ok: true; transcript: string; backend: "gemini" | "http" | "cli" }
  | {
      ok: false;
      code:
        | "unconfigured"
        | "invalid-config"
        | "empty-audio"
        | "too-large"
        | "http-error"
        | "cli-error"
        | "empty-transcript";
      error: string;
    };

export type ExecFileRunner = (
  file: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; windowsHide: boolean },
) => Promise<{ stdout: string; stderr: string }>;

const BLOCKED_HOSTNAMES = new Set([
  "0.0.0.0",
  "::",
  "metadata",
  "metadata.google.internal",
  "metadata.azure.internal",
  "metadata.packet.net",
  "instance-data",
]);

function normalizeHost(hostname: string): string {
  return hostname.replace(/^\[/, "").replace(/\]$/, "").replace(/\.+$/, "").toLowerCase();
}

function isLoopbackHost(host: string): boolean {
  if (host === "localhost" || host === "::1" || host === "0:0:0:0:0:0:0:1") return true;
  if (/^127(?:\.\d{1,3}){3}$/.test(host)) return true;
  if (/^::ffff:127(?:\.\d{1,3}){3}$/.test(host)) return true;
  if (/^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(host)) return true;
  return false;
}

function isBlockedMetadataOrLinkLocalHost(host: string): boolean {
  if (BLOCKED_HOSTNAMES.has(host)) return true;
  // IPv4 link-local (169.254.0.0/16 — AWS/GCP/Azure IMDS) and unspecified 0.0.0.0/8.
  if (/^169\.254(?:\.\d{1,3}){2}$/.test(host)) return true;
  if (/^0(?:\.\d{1,3}){3}$/.test(host)) return true;
  // IPv4-mapped IPv6 forms (dotted or hex).
  if (/^::ffff:169\.254(?:\.\d{1,3}){2}$/.test(host)) return true;
  if (/^::ffff:a9fe:[0-9a-f]{1,4}$/.test(host)) return true;
  if (/^::ffff:0(?:\.\d{1,3}){3}$/.test(host)) return true;
  if (/^::ffff:0{1,4}:[0-9a-f]{1,4}$/.test(host)) return true;
  // IPv6 link-local fe80::/10 (fe80..febf).
  if (/^fe[89ab][0-9a-f]:/.test(host)) return true;
  return false;
}

/**
 * Validate an STT HTTP endpoint URL against SSRF, embedded credentials,
 * non-HTTP(S) schemes, cloud metadata / link-local addresses, and cleartext
 * non-loopback HTTP.
 */
export function validateVoiceSttUrl(
  rawUrl: string,
): { ok: true; url: string } | { ok: false; reason: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) return { ok: false, reason: "DISCORD_VOICE_STT_URL is empty" };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "DISCORD_VOICE_STT_URL is not a valid URL" };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, reason: "DISCORD_VOICE_STT_URL must use https:// or loopback http://" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "DISCORD_VOICE_STT_URL must not embed credentials" };
  }
  const host = normalizeHost(parsed.hostname);
  if (!host) return { ok: false, reason: "DISCORD_VOICE_STT_URL is missing a hostname" };
  if (isBlockedMetadataOrLinkLocalHost(host)) {
    return { ok: false, reason: "DISCORD_VOICE_STT_URL targets a blocked link-local or metadata host" };
  }
  if (parsed.protocol === "http:" && !isLoopbackHost(host)) {
    return { ok: false, reason: "DISCORD_VOICE_STT_URL must use https:// for non-loopback hosts" };
  }
  return { ok: true, url: parsed.toString() };
}

/**
 * Strictly validate a Gemini model identifier before interpolating it into the
 * `generativelanguage.googleapis.com` URL path (prevents path traversal).
 */
export function validateGeminiModelId(
  rawModel: string,
): { ok: true; model: string } | { ok: false; reason: string } {
  const model = rawModel.trim();
  if (!model) return { ok: false, reason: "DISCORD_VOICE_STT_MODEL is empty" };
  if (
    model.length > MAX_VOICE_MODEL_CHARS ||
    !GEMINI_MODEL_ID_RE.test(model) ||
    model === "." ||
    model === ".." ||
    model.includes("..")
  ) {
    return {
      ok: false,
      reason: "DISCORD_VOICE_STT_MODEL must match /^[a-zA-Z0-9._-]+$/ without path traversal",
    };
  }
  return { ok: true, model };
}

const DISALLOWED_UNQUOTED_SHELL_CHARS = new Set([";", "|", "&", "`", "<", ">", "(", ")", "$"]);

/**
 * Safely tokenize a CLI command string into `[executable, ...args]` for `execFile`.
 * Rejects shell metacharacters outside quotes, control characters, and unclosed quotes
 * so `DISCORD_VOICE_STT_CMD` can never run through `sh -c`.
 */
export function tokenizeVoiceSttCommand(
  rawCmd: string,
): { ok: true; argv: string[] } | { ok: false; reason: string } {
  const trimmed = rawCmd.trim();
  if (!trimmed) return { ok: false, reason: "DISCORD_VOICE_STT_CMD is empty" };
  if (/[\r\n\0]/.test(trimmed)) {
    return { ok: false, reason: "DISCORD_VOICE_STT_CMD must be a single line" };
  }

  const tokens: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let hasToken = false;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        current += ch;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
      } else if (ch === "\\" && i + 1 < trimmed.length) {
        const next = trimmed[i + 1]!;
        if (next === '"' || next === "\\") {
          current += next;
          i += 1;
        } else {
          current += ch;
        }
      } else {
        current += ch;
      }
      continue;
    }

    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      hasToken = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      hasToken = true;
      continue;
    }
    if (DISALLOWED_UNQUOTED_SHELL_CHARS.has(ch)) {
      return {
        ok: false,
        reason: `DISCORD_VOICE_STT_CMD contains disallowed shell metacharacter '${ch}'`,
      };
    }
    current += ch;
    hasToken = true;
  }

  if (inSingle || inDouble) {
    return { ok: false, reason: "DISCORD_VOICE_STT_CMD has an unclosed quote" };
  }
  if (hasToken) tokens.push(current);
  if (tokens.length === 0 || !tokens[0]!.trim()) {
    return { ok: false, reason: "DISCORD_VOICE_STT_CMD is missing an executable" };
  }
  return { ok: true, argv: tokens };
}

function invalidVoiceConfig(reason: string): DiscordVoiceSttConfig {
  return {
    backend: null,
    url: null,
    apiKey: null,
    model: null,
    cmd: null,
    configError: reason,
  };
}

/**
 * Resolve voice STT configuration strictly from explicit `DISCORD_VOICE_STT_*`
 * environment variables. Never reads ambient `OPENAI_API_KEY`, `GEMINI_API_KEY`,
 * or `GOOGLE_API_KEY`.
 */
export function resolveVoiceSttConfig(
  env: Record<string, string | undefined>,
): DiscordVoiceSttConfig {
  const rawProvider = (env.DISCORD_VOICE_STT_PROVIDER || "").trim().toLowerCase();
  const rawUrl = (env.DISCORD_VOICE_STT_URL || "").trim();
  const explicitApiKey = (env.DISCORD_VOICE_STT_API_KEY || "").trim();
  const rawModel = (env.DISCORD_VOICE_STT_MODEL || "").trim();
  const rawCmd = (env.DISCORD_VOICE_STT_CMD || "").trim();

  let targetBackend: "gemini" | "http" | "cli" | null = null;
  if (rawProvider) {
    if (rawProvider === "gemini" || rawProvider === "google") {
      targetBackend = "gemini";
    } else if (rawProvider === "openai" || rawProvider === "http" || rawProvider === "whisper") {
      targetBackend = "http";
    } else if (rawProvider === "cli") {
      targetBackend = "cli";
    } else {
      const reason = "Unsupported DISCORD_VOICE_STT_PROVIDER (expected gemini, openai, or cli)";
      log.warn("invalid voice STT provider", { reason });
      return invalidVoiceConfig(reason);
    }
  } else if (rawCmd) {
    targetBackend = "cli";
  } else if (rawModel.toLowerCase().startsWith("gemini") && !rawUrl) {
    targetBackend = "gemini";
  } else if (rawUrl || explicitApiKey) {
    targetBackend = "http";
  }

  if (targetBackend === null) {
    return {
      backend: null,
      url: null,
      apiKey: null,
      model: null,
      cmd: null,
      configError: null,
    };
  }

  if (targetBackend === "gemini") {
    const modelCheck = validateGeminiModelId(rawModel || DEFAULT_VOICE_STT_GEMINI_MODEL);
    if (!modelCheck.ok) {
      log.warn("invalid Gemini voice STT model", { reason: modelCheck.reason });
      return invalidVoiceConfig(modelCheck.reason);
    }
    if (!explicitApiKey) {
      const reason = "DISCORD_VOICE_STT_API_KEY is required when using Gemini voice STT";
      log.warn("missing Gemini voice STT API key", { reason });
      return invalidVoiceConfig(reason);
    }
    const targetUrl = rawUrl || `${DEFAULT_VOICE_STT_GEMINI_BASE_URL}/${encodeURIComponent(modelCheck.model)}:generateContent`;
    const validated = validateVoiceSttUrl(targetUrl);
    if (!validated.ok) {
      log.warn("invalid Gemini voice STT URL", { reason: validated.reason });
      return invalidVoiceConfig(validated.reason);
    }
    return {
      backend: "gemini",
      url: validated.url,
      apiKey: explicitApiKey,
      model: modelCheck.model,
      cmd: null,
      configError: null,
    };
  }

  if (targetBackend === "http") {
    const model = rawModel || DEFAULT_VOICE_STT_MODEL;
    if (/[\r\n\0]/.test(model) || model.length > MAX_VOICE_MODEL_CHARS) {
      const reason = "DISCORD_VOICE_STT_MODEL must be a single line of at most 128 characters";
      log.warn("invalid HTTP voice STT model", { reason });
      return invalidVoiceConfig(reason);
    }
    const targetUrl = rawUrl || DEFAULT_VOICE_STT_URL;
    const validated = validateVoiceSttUrl(targetUrl);
    if (!validated.ok) {
      log.warn("invalid voice STT HTTP configuration", { reason: validated.reason });
      return invalidVoiceConfig(validated.reason);
    }
    if (!rawUrl && !explicitApiKey) {
      const reason = "DISCORD_VOICE_STT_API_KEY is required when using OpenAI voice STT";
      log.warn("missing OpenAI voice STT API key", { reason });
      return invalidVoiceConfig(reason);
    }
    return {
      backend: "http",
      url: validated.url,
      apiKey: explicitApiKey || null,
      model,
      cmd: null,
      configError: null,
    };
  }

  // targetBackend === "cli"
  if (!rawCmd) {
    const reason = "DISCORD_VOICE_STT_CMD is required when DISCORD_VOICE_STT_PROVIDER=cli";
    log.warn("missing CLI voice STT command", { reason });
    return invalidVoiceConfig(reason);
  }
  const tokenized = tokenizeVoiceSttCommand(rawCmd);
  if (!tokenized.ok) {
    log.warn("invalid voice STT CLI configuration", { reason: tokenized.reason });
    return invalidVoiceConfig(tokenized.reason);
  }
  return {
    backend: "cli",
    url: null,
    apiKey: null,
    model: null,
    cmd: tokenized.argv,
    configError: null,
  };
}

/** Return strictly sanitized public status (never includes keys, URLs, or command lines). */
export function getVoiceSttPublicStatus(config: DiscordVoiceSttConfig): VoiceSttPublicStatus {
  const configured = config.backend !== null;
  const sanitizedModel =
    configured && (config.backend === "gemini" || config.backend === "http") && config.model
      ? config.model.trim().slice(0, MAX_VOICE_MODEL_CHARS)
      : null;
  return {
    voiceSttConfigured: configured,
    voiceSttBackend: config.backend,
    voiceSttModel: sanitizedModel,
  };
}

/** Strip codec parameters and normalize an audio Content-Type header value. */
export function normalizeAudioMimeType(rawContentType: string | undefined): string {
  if (typeof rawContentType !== "string") return "";
  return rawContentType.split(";")[0]!.trim().toLowerCase();
}

/** True when `rawContentType` normalizes to one of the allowed browser MediaRecorder MIME types. */
export function isAllowedBrowserVoiceMimeType(
  rawContentType: string | undefined,
): rawContentType is BrowserVoiceMimeType {
  return BROWSER_VOICE_MIME_SET.has(normalizeAudioMimeType(rawContentType));
}

export type BrowserVoiceUploadValidation =
  | { ok: true; mimeType: BrowserVoiceMimeType; filename: string }
  | {
      ok: false;
      code: "unsupported-mime" | "invalid-duration" | "empty-audio" | "too-large";
      status: 400 | 413 | 415;
      error: string;
    };

/**
 * Validate browser voice-note upload metadata (strict MIME allowlist, duration cap,
 * and byte-size cap) before feeding audio to the shared STT engine.
 */
export function validateBrowserVoiceUpload(input: {
  contentType?: string;
  sizeBytes?: number;
  durationSec?: number;
  maxAudioBytes?: number;
  maxDurationSec?: number;
}): BrowserVoiceUploadValidation {
  const mime = normalizeAudioMimeType(input.contentType);
  if (!BROWSER_VOICE_MIME_SET.has(mime)) {
    return {
      ok: false,
      code: "unsupported-mime",
      status: 415,
      error: "Unsupported audio format. Allowed types: audio/webm, audio/ogg, audio/mp4.",
    };
  }
  const maxDurationSec = input.maxDurationSec ?? MAX_VOICE_DURATION_SEC;
  if (input.durationSec !== undefined) {
    if (!Number.isFinite(input.durationSec) || input.durationSec < 0) {
      return {
        ok: false,
        code: "invalid-duration",
        status: 400,
        error: "Invalid recording duration.",
      };
    }
    if (input.durationSec > maxDurationSec) {
      return {
        ok: false,
        code: "invalid-duration",
        status: 400,
        error: `Audio recording exceeds the ${maxDurationSec}s duration limit.`,
      };
    }
  }
  const maxAudioBytes = input.maxAudioBytes ?? MAX_AUDIO_BYTES;
  if (input.sizeBytes !== undefined) {
    if (!Number.isFinite(input.sizeBytes) || input.sizeBytes <= 0) {
      return {
        ok: false,
        code: "empty-audio",
        status: 400,
        error: "Audio recording is empty.",
      };
    }
    if (input.sizeBytes > maxAudioBytes) {
      return {
        ok: false,
        code: "too-large",
        status: 413,
        error: `Audio recording exceeds the ${(maxAudioBytes / (1024 * 1024)).toFixed(1)}MB limit.`,
      };
    }
  }

  const typedMime = mime as BrowserVoiceMimeType;
  const ext = typedMime === "audio/webm" ? ".webm" : typedMime === "audio/mp4" ? ".mp4" : ".ogg";
  return {
    ok: true,
    mimeType: typedMime,
    filename: `voice-note${ext}`,
  };
}

function extractOggDurationSec(buf: Buffer): number | null {
  let offset = 0;
  let sampleRate = 0;
  let maxGranule = -1n;
  let pages = 0;

  while (offset + 27 <= buf.length && pages < 50_000) {
    if (
      buf[offset] !== 0x4f || // O
      buf[offset + 1] !== 0x67 || // g
      buf[offset + 2] !== 0x67 || // g
      buf[offset + 3] !== 0x53 // S
    ) {
      break;
    }
    const numSegments = buf[offset + 26]!;
    const tableEnd = offset + 27 + numSegments;
    if (tableEnd > buf.length) break;

    let payloadLen = 0;
    for (let i = 0; i < numSegments; i++) {
      payloadLen += buf[offset + 27 + i]!;
    }
    const pageEnd = tableEnd + payloadLen;
    if (pageEnd > buf.length) break;

    if (pages === 0) {
      if (payloadLen >= 8 && buf.subarray(tableEnd, tableEnd + 8).toString("ascii") === "OpusHead") {
        sampleRate = 48_000;
      } else if (
        payloadLen >= 16 &&
        buf[tableEnd] === 0x01 &&
        buf.subarray(tableEnd + 1, tableEnd + 7).toString("ascii") === "vorbis"
      ) {
        sampleRate = buf.readUInt32LE(tableEnd + 12);
      } else {
        return null;
      }
    }

    const granule = buf.readBigInt64LE(offset + 6);
    if (granule >= 0n && granule > maxGranule) {
      maxGranule = granule;
    }

    offset = pageEnd;
    pages += 1;
  }

  if (sampleRate <= 0 || maxGranule < 0n) return null;
  const sec = Number(maxGranule) / sampleRate;
  return Number.isFinite(sec) && sec >= 0 ? sec : null;
}

function extractMp4DurationSec(buf: Buffer): number | null {
  let timescale = 0;
  let mvhdDuration = 0;
  let mehdDuration = 0;

  const walk = (start: number, end: number, depth: number): void => {
    if (depth > 4) return;
    let offset = start;
    let boxes = 0;
    while (offset + 8 <= end && boxes < 10_000) {
      let size = buf.readUInt32BE(offset);
      const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
      let headerSize = 8;
      if (size === 1) {
        if (offset + 16 > end) break;
        const ext = Number(buf.readBigUInt64BE(offset + 8));
        if (!Number.isSafeInteger(ext) || ext < 16) break;
        size = ext;
        headerSize = 16;
      } else if (size === 0) {
        size = end - offset;
      }
      if (size < headerSize || offset + size > end) break;

      const bodyStart = offset + headerSize;
      const bodyEnd = offset + size;

      if (type === "moov" || type === "mvex") {
        walk(bodyStart, bodyEnd, depth + 1);
      } else if (type === "mvhd" && bodyStart + 4 <= bodyEnd) {
        const version = buf[bodyStart]!;
        if (version === 0 && bodyStart + 20 <= bodyEnd) {
          timescale = buf.readUInt32BE(bodyStart + 12);
          const dur = buf.readUInt32BE(bodyStart + 16);
          if (dur !== 0xffffffff) mvhdDuration = dur;
        } else if (version === 1 && bodyStart + 32 <= bodyEnd) {
          timescale = buf.readUInt32BE(bodyStart + 20);
          const durBig = buf.readBigUInt64BE(bodyStart + 24);
          if (durBig !== 0xffffffffffffffffn) mvhdDuration = Number(durBig);
        }
      } else if (type === "mehd" && bodyStart + 4 <= bodyEnd) {
        const version = buf[bodyStart]!;
        if (version === 0 && bodyStart + 8 <= bodyEnd) {
          mehdDuration = buf.readUInt32BE(bodyStart + 4);
        } else if (version === 1 && bodyStart + 12 <= bodyEnd) {
          mehdDuration = Number(buf.readBigUInt64BE(bodyStart + 4));
        }
      }

      offset = bodyEnd;
      boxes += 1;
    }
  };

  walk(0, buf.length, 0);
  if (timescale <= 0) return null;
  const bestDuration = Math.max(mvhdDuration, mehdDuration);
  if (bestDuration <= 0) return null;
  const sec = bestDuration / timescale;
  return Number.isFinite(sec) && sec >= 0 ? sec : null;
}

function readEbmlVint(
  buf: Buffer,
  offset: number,
  end: number,
  stripMarker: boolean,
): { value: number; length: number; unknown: boolean } | null {
  if (offset >= end) return null;
  const first = buf[offset]!;
  if (first === 0) return null;
  let length = 1;
  let mask = 0x80;
  while (length <= 8 && (first & mask) === 0) {
    mask >>= 1;
    length += 1;
  }
  if (length > 8 || offset + length > end) return null;

  let value = stripMarker ? first & (mask - 1) : first;
  let allOnes = stripMarker ? (first & (mask - 1)) === mask - 1 : false;
  for (let i = 1; i < length; i++) {
    const b = buf[offset + i]!;
    value = value * 256 + b;
    if (b !== 0xff) allOnes = false;
  }
  if (!Number.isSafeInteger(value)) return null;
  return { value, length, unknown: stripMarker && allOnes };
}

function readBigEndianUint(buf: Buffer, offset: number, length: number): number | null {
  if (length <= 0 || length > 8 || offset + length > buf.length) return null;
  let value = 0;
  for (let i = 0; i < length; i++) {
    value = value * 256 + buf[offset + i]!;
  }
  return Number.isSafeInteger(value) ? value : null;
}

function extractWebmDurationSec(buf: Buffer): number | null {
  // EBML header magic 0x1A45DFA3
  if (buf.length < 4 || buf.readUInt32BE(0) !== 0x1a45dfa3) return null;
  let timestampScaleNs = 1_000_000;
  let infoDurationTicks: number | null = null;
  let maxClusterTimestamp: number | null = null;
  let iterations = 0;

  const parseSegment = (start: number, end: number): void => {
    let offset = start;
    while (offset < end && iterations < 50_000) {
      iterations += 1;
      const id = readEbmlVint(buf, offset, end, false);
      if (!id) break;
      offset += id.length;
      const size = readEbmlVint(buf, offset, end, true);
      if (!size) break;
      offset += size.length;
      const elemEnd = size.unknown ? end : Math.min(end, offset + size.value);

      if (id.value === 0x1549a966) {
        // Info element
        let infoOff = offset;
        while (infoOff < elemEnd && iterations < 50_000) {
          iterations += 1;
          const subId = readEbmlVint(buf, infoOff, elemEnd, false);
          if (!subId) break;
          infoOff += subId.length;
          const subSize = readEbmlVint(buf, infoOff, elemEnd, true);
          if (!subSize || subSize.unknown) break;
          infoOff += subSize.length;
          const subEnd = Math.min(elemEnd, infoOff + subSize.value);
          if (subId.value === 0x2ad7b1) {
            const scale = readBigEndianUint(buf, infoOff, subEnd - infoOff);
            if (scale && scale > 0) timestampScaleNs = scale;
          } else if (subId.value === 0x4489) {
            const len = subEnd - infoOff;
            if (len === 4) {
              const v = buf.readFloatBE(infoOff);
              if (Number.isFinite(v) && v >= 0) infoDurationTicks = v;
            } else if (len === 8) {
              const v = buf.readDoubleBE(infoOff);
              if (Number.isFinite(v) && v >= 0) infoDurationTicks = v;
            }
          }
          infoOff = subEnd;
        }
      } else if (id.value === 0x1f43b675) {
        // Cluster element — read its Timestamp (0xE7) if present
        let clusterOff = offset;
        while (clusterOff < elemEnd && iterations < 50_000) {
          iterations += 1;
          const subId = readEbmlVint(buf, clusterOff, elemEnd, false);
          if (!subId) break;
          clusterOff += subId.length;
          const subSize = readEbmlVint(buf, clusterOff, elemEnd, true);
          if (!subSize || subSize.unknown) break;
          clusterOff += subSize.length;
          const subEnd = Math.min(elemEnd, clusterOff + subSize.value);
          if (subId.value === 0xe7) {
            const ts = readBigEndianUint(buf, clusterOff, subEnd - clusterOff);
            if (ts !== null && (maxClusterTimestamp === null || ts > maxClusterTimestamp)) {
              maxClusterTimestamp = ts;
            }
            break;
          }
          clusterOff = subEnd;
        }
      }

      if (size.unknown) break;
      offset = elemEnd;
    }
  };

  // Walk top-level elements (EBML header + Segment 0x18538067)
  let top = 0;
  while (top < buf.length && iterations < 50_000) {
    iterations += 1;
    const id = readEbmlVint(buf, top, buf.length, false);
    if (!id) break;
    top += id.length;
    const size = readEbmlVint(buf, top, buf.length, true);
    if (!size) break;
    top += size.length;
    const elemEnd = size.unknown ? buf.length : Math.min(buf.length, top + size.value);
    if (id.value === 0x18538067) {
      parseSegment(top, elemEnd);
      break;
    }
    if (size.unknown) break;
    top = elemEnd;
  }

  let bestSec: number | null = null;
  if (infoDurationTicks !== null) {
    bestSec = (infoDurationTicks * timestampScaleNs) / 1e9;
  }
  if (maxClusterTimestamp !== null) {
    const clusterSec = (maxClusterTimestamp * timestampScaleNs) / 1e9;
    if (bestSec === null || clusterSec > bestSec) bestSec = clusterSec;
  }
  return bestSec !== null && Number.isFinite(bestSec) && bestSec >= 0 ? bestSec : null;
}

/**
 * Inspect browser audio container bytes (`audio/ogg`, `audio/mp4`, `audio/webm`)
 * to determine media duration in seconds without spawning external tools.
 * Returns `null` if the buffer lacks duration metadata.
 */
export function extractAudioDurationSec(
  audio: Buffer,
  mimeType: BrowserVoiceMimeType,
): number | null {
  try {
    if (mimeType === "audio/ogg") return extractOggDurationSec(audio);
    if (mimeType === "audio/mp4") return extractMp4DurationSec(audio);
    if (mimeType === "audio/webm") return extractWebmDurationSec(audio);
    return null;
  } catch {
    return null;
  }
}

/**
 * Map an internal STT failure to a strictly sanitized HTTP status + client message.
 * Never echoes API keys, raw provider response bodies, URLs, or local paths.
 */
export function sanitizeVoiceSttError(
  result: Extract<VoiceTranscriptionResult, { ok: false }>,
  opts: { remoteCaller?: boolean } = {},
): { status: number; error: string } {
  const remote = opts.remoteCaller === true;
  switch (result.code) {
    case "unconfigured":
      return {
        status: 503,
        error: remote
          ? "Voice transcription is not configured."
          : "Voice transcription is not configured. Configure DISCORD_VOICE_STT_* in discord.env and restart PiDash.",
      };
    case "invalid-config":
      return {
        status: 503,
        error: remote
          ? "Voice transcription is unavailable."
          : "Voice transcription configuration is invalid. Check DISCORD_VOICE_STT_* settings and restart PiDash.",
      };
    case "empty-audio":
      return { status: 400, error: "Audio recording is empty." };
    case "too-large":
      return { status: 413, error: "Audio recording exceeds the 10.0MB limit." };
    case "empty-transcript":
      return { status: 422, error: "No speech detected in the recording." };
    case "http-error":
      return {
        status: 502,
        error:
          result.error === "STT request timed out."
            ? "Voice transcription timed out. Please try again."
            : "Voice transcription failed. Please try again.",
      };
    case "cli-error":
      return { status: 502, error: "Voice transcription failed. Please try again." };
  }
}

function safeAudioExtension(filename: string, contentType?: string): string {
  const match = filename.toLowerCase().match(/\.(ogg|mp3|wav|m4a|mp4|webm)$/);
  if (match) return `.${match[1]}`;
  const mime = normalizeAudioMimeType(contentType);
  if (mime === "audio/mpeg" || mime === "audio/mp3") return ".mp3";
  if (mime === "audio/wav" || mime === "audio/x-wav" || mime === "audio/wave") return ".wav";
  if (mime === "audio/mp4" || mime === "audio/m4a" || mime === "audio/x-m4a") return ".m4a";
  if (mime === "audio/webm") return ".webm";
  return ".ogg";
}

function sanitizeAudioFilename(filename: string, contentType?: string): string {
  const cleaned = filename
    .replace(/[\\/]+/g, "_")
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 80);
  if (cleaned && /\.(ogg|mp3|wav|m4a|mp4|webm)$/i.test(cleaned)) return cleaned;
  return `${cleaned || "voice-message"}${safeAudioExtension(filename, contentType)}`;
}

function defaultExecFileRunner(
  file: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; windowsHide: boolean },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    nodeExecFile(file, [...args], { ...options, encoding: "utf8" }, (error, stdout, stderr) => {
      if (error) {
        reject(error);
        return;
      }
      resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

function extractTranscriptText(body: string, contentType: string): string {
  const trimmed = body.trim();
  if (!trimmed) return "";
  const mime = contentType.split(";")[0]!.trim().toLowerCase();
  if (mime === "text/plain") return trimmed;
  try {
    const parsed = JSON.parse(trimmed) as { text?: unknown };
    if (typeof parsed?.text === "string") return parsed.text.trim();
  } catch {
    // Plain-text responses without explicit text/plain header still work cleanly.
    if (!trimmed.startsWith("{") && !trimmed.startsWith("<")) {
      return trimmed;
    }
  }
  return "";
}

function extractGeminiTranscriptText(body: string): string {
  const trimmed = body.trim();
  if (!trimmed) return "";
  try {
    const parsed = JSON.parse(trimmed) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{ text?: unknown; thought?: unknown }>;
        };
      }>;
    };
    const parts = parsed?.candidates?.[0]?.content?.parts;
    if (!Array.isArray(parts)) return "";
    return parts
      .filter(
        (part): part is { text: string; thought?: unknown } =>
          typeof part?.text === "string" && part.thought !== true,
      )
      .map((part) => part.text)
      .join("\n")
      .trim();
  } catch {
    return "";
  }
}

async function readResponseWithLimit(
  response: Response,
  maxBytes: number,
): Promise<{ ok: true; buffer: Buffer } | { ok: false; size: number }> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    try {
      await response.body?.cancel();
    } catch {
      // ignore stream cancel errors
    }
    return { ok: false, size: declared };
  }

  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return { ok: false, size: total };
        }
        chunks.push(value);
      }
      return { ok: true, buffer: Buffer.concat(chunks, total) };
    } finally {
      reader.releaseLock();
    }
  }

  const fallback = Buffer.from(await response.arrayBuffer());
  if (fallback.length > maxBytes) {
    return { ok: false, size: fallback.length };
  }
  return { ok: true, buffer: fallback };
}

/**
 * Transcribe an inbound audio buffer using the configured Google Gemini,
 * OpenAI-compatible HTTP Whisper, or local `execFile` CLI backend.
 */
export async function transcribeVoiceAudio(
  input: { audio: Buffer; filename: string; contentType?: string },
  opts: {
    config: DiscordVoiceSttConfig;
    tempDir?: string;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
    execFileImpl?: ExecFileRunner;
  },
): Promise<VoiceTranscriptionResult> {
  const { config } = opts;
  if (config.backend === null) {
    if (config.configError) {
      return { ok: false, code: "invalid-config", error: config.configError };
    }
    return { ok: false, code: "unconfigured", error: VOICE_STT_UNCONFIGURED_HINT };
  }

  if (input.audio.length === 0) {
    return { ok: false, code: "empty-audio", error: "Voice attachment is empty." };
  }
  if (input.audio.length > MAX_AUDIO_BYTES) {
    return { ok: false, code: "too-large", error: "Voice attachment exceeds the 10.0MB limit." };
  }

  const timeoutMs = opts.timeoutMs ?? DEFAULT_VOICE_STT_TIMEOUT_MS;

  if (config.backend === "gemini") {
    if (!config.apiKey) {
      return {
        ok: false,
        code: "invalid-config",
        error: "DISCORD_VOICE_STT_API_KEY is required when using Gemini voice STT",
      };
    }
    const validated = validateVoiceSttUrl(config.url ?? "");
    if (!validated.ok) {
      return { ok: false, code: "invalid-config", error: validated.reason };
    }
    const fetchImpl = opts.fetchImpl ?? fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const mime = normalizeAudioMimeType(input.contentType) || "audio/ogg";
      const payload = {
        contents: [
          {
            parts: [
              { text: GEMINI_TRANSCRIBE_PROMPT },
              {
                inlineData: {
                  mimeType: mime,
                  data: input.audio.toString("base64"),
                },
              },
            ],
          },
        ],
      };

      const response = await fetchImpl(validated.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "x-goog-api-key": config.apiKey,
        },
        body: JSON.stringify(payload),
        redirect: "error",
        signal: controller.signal,
      });

      if (!response.ok) {
        log.warn("voice STT Gemini request failed", { status: response.status });
        return {
          ok: false,
          code: "http-error",
          error: `STT endpoint returned HTTP ${response.status}.`,
        };
      }

      const bodyResult = await readResponseWithLimit(response, MAX_VOICE_STT_RESPONSE_BYTES);
      if (!bodyResult.ok) {
        log.warn("voice STT Gemini body exceeded size cap", {
          size: bodyResult.size,
          limit: MAX_VOICE_STT_RESPONSE_BYTES,
        });
        return { ok: false, code: "http-error", error: "STT response exceeded size limit." };
      }

      const transcript = extractGeminiTranscriptText(
        bodyResult.buffer.toString("utf-8"),
      ).slice(0, MAX_VOICE_TRANSCRIPT_CHARS);

      if (!transcript) {
        return { ok: false, code: "empty-transcript", error: "Transcription returned empty text." };
      }
      log.info("voice message transcribed via Gemini", {
        bytes: input.audio.length,
        transcriptChars: transcript.length,
        model: config.model,
      });
      return { ok: true, transcript, backend: "gemini" };
    } catch (error) {
      const aborted = (error as { name?: string })?.name === "AbortError";
      log.warn("voice STT Gemini error", { aborted, error: String(error) });
      return {
        ok: false,
        code: "http-error",
        error: aborted ? "STT request timed out." : "STT HTTP request failed.",
      };
    } finally {
      clearTimeout(timer);
    }
  }

  if (config.backend === "http") {
    const validated = validateVoiceSttUrl(config.url ?? "");
    if (!validated.ok) {
      return { ok: false, code: "invalid-config", error: validated.reason };
    }
    const fetchImpl = opts.fetchImpl ?? fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const mime = normalizeAudioMimeType(input.contentType) || "audio/ogg";
      const safeName = sanitizeAudioFilename(input.filename, mime);
      const form = new FormData();
      form.append("file", new Blob([new Uint8Array(input.audio)], { type: mime }), safeName);
      form.append("model", config.model || DEFAULT_VOICE_STT_MODEL);
      form.append("response_format", "json");

      const headers: Record<string, string> = { Accept: "application/json, text/plain" };
      if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;

      const response = await fetchImpl(validated.url, {
        method: "POST",
        headers,
        body: form,
        redirect: "error",
        signal: controller.signal,
      });

      if (!response.ok) {
        log.warn("voice STT HTTP request failed", { status: response.status });
        return {
          ok: false,
          code: "http-error",
          error: `STT endpoint returned HTTP ${response.status}.`,
        };
      }

      const bodyResult = await readResponseWithLimit(response, MAX_VOICE_STT_RESPONSE_BYTES);
      if (!bodyResult.ok) {
        log.warn("voice STT HTTP body exceeded size cap", {
          size: bodyResult.size,
          limit: MAX_VOICE_STT_RESPONSE_BYTES,
        });
        return { ok: false, code: "http-error", error: "STT response exceeded size limit." };
      }

      const transcript = extractTranscriptText(
        bodyResult.buffer.toString("utf-8"),
        response.headers.get("content-type") || "",
      ).slice(0, MAX_VOICE_TRANSCRIPT_CHARS);

      if (!transcript) {
        return { ok: false, code: "empty-transcript", error: "Transcription returned empty text." };
      }
      log.info("voice message transcribed via HTTP", {
        bytes: input.audio.length,
        transcriptChars: transcript.length,
      });
      return { ok: true, transcript, backend: "http" };
    } catch (error) {
      const aborted = (error as { name?: string })?.name === "AbortError";
      log.warn("voice STT HTTP error", { aborted, error: String(error) });
      return {
        ok: false,
        code: "http-error",
        error: aborted ? "STT request timed out." : "STT HTTP request failed.",
      };
    } finally {
      clearTimeout(timer);
    }
  }

  // Local CLI backend via execFile (never sh -c), with guaranteed temp-file cleanup.
  if (!config.cmd || config.cmd.length === 0) {
    return { ok: false, code: "invalid-config", error: "DISCORD_VOICE_STT_CMD is empty." };
  }

  const execFileImpl = opts.execFileImpl ?? defaultExecFileRunner;
  const dir = opts.tempDir || path.join(os.tmpdir(), "pi-discord-voice");
  const ext = safeAudioExtension(input.filename, input.contentType);
  let tempPath: string | null = null;

  try {
    fs.mkdirSync(dir, { recursive: true });
    for (let attempt = 0; attempt < 16; attempt++) {
      const candidate = path.join(dir, `voice-${crypto.randomBytes(8).toString("hex")}${ext}`);
      try {
        fs.writeFileSync(candidate, input.audio, { flag: "wx", mode: 0o600 });
        tempPath = candidate;
        break;
      } catch (err: any) {
        if (err?.code === "EEXIST") continue;
        throw err;
      }
    }
    if (!tempPath) {
      return { ok: false, code: "cli-error", error: "Could not create temporary voice file." };
    }

    const [executable, ...rawArgs] = config.cmd;
    let substituted = false;
    const args = rawArgs.map((arg) => {
      if (arg.includes("{file}")) {
        substituted = true;
        return arg.replaceAll("{file}", tempPath!);
      }
      return arg;
    });
    if (!substituted) args.push(tempPath);

    const { stdout } = await execFileImpl(executable!, args, {
      timeout: timeoutMs,
      maxBuffer: MAX_VOICE_STT_RESPONSE_BYTES,
      windowsHide: true,
    });
    const transcript = stdout.trim().slice(0, MAX_VOICE_TRANSCRIPT_CHARS);
    if (!transcript) {
      return { ok: false, code: "empty-transcript", error: "Local STT command returned empty output." };
    }
    log.info("voice message transcribed via CLI", {
      bytes: input.audio.length,
      transcriptChars: transcript.length,
    });
    return { ok: true, transcript, backend: "cli" };
  } catch (error) {
    log.warn("voice STT CLI execution failed", { error: String(error) });
    return { ok: false, code: "cli-error", error: "Local STT command failed." };
  } finally {
    if (tempPath) {
      try {
        fs.rmSync(tempPath, { force: true });
      } catch (cleanupErr) {
        log.warn("failed to remove temporary voice file", { error: String(cleanupErr) });
      }
    }
  }
}

/**
 * Split a transcribed voice message into one or more Discord-safe echo chunks
 * (`<= 2,000` chars each) so long dictations never drop text between the channel
 * echo and what is forwarded to Pi.
 */
export function formatVoiceTranscriptEchoChunks(transcript: string): string[] {
  const collapsed = transcript.trim().replace(/\s+/g, " ");
  // Escape markdown asterisks BEFORE chunking so expansion never exceeds Discord's 2,000-char cap.
  const escaped = collapsed.replace(/\*/g, "\\*");
  if (escaped.length <= VOICE_ECHO_MAX_CHARS) {
    return [`🎙️ *"${escaped}"*`];
  }

  const chunks: string[] = [];
  let offset = 0;
  while (offset < escaped.length) {
    const isFirst = chunks.length === 0;
    const prefix = isFirst ? '🎙️ *"' : '🎙️ *"(cont.) ';
    const suffix = '"*';
    const budget = Math.min(VOICE_ECHO_MAX_CHARS, 2000 - prefix.length - suffix.length);
    let end = Math.min(offset + budget, escaped.length);

    if (end < escaped.length) {
      // Prefer breaking on whitespace in the latter half of the chunk.
      const spaceIdx = escaped.lastIndexOf(" ", end);
      if (spaceIdx > offset + Math.floor(budget * 0.5)) {
        end = spaceIdx;
      }
      // Never split a `\*` escape pair across chunks.
      let trailingSlashes = 0;
      for (let i = end - 1; i >= offset && escaped[i] === "\\"; i--) {
        trailingSlashes += 1;
      }
      if (trailingSlashes % 2 === 1 && end > offset + 1) {
        end -= 1;
      }
    }

    const piece = escaped.slice(offset, end).trim();
    if (piece) {
      chunks.push(`${prefix}${piece}${suffix}`);
    }
    offset = end;
    while (offset < escaped.length && escaped[offset] === " ") {
      offset += 1;
    }
  }

  return chunks.length > 0 ? chunks : ['🎙️ *""*'];
}

/**
 * Format the first channel confirmation echo chunk (`🎙️ *"<transcript>"*`,
 * guaranteed `<= 2,000` chars). Callers handling full dictations should use
 * `formatVoiceTranscriptEchoChunks`.
 */
export function formatVoiceTranscriptEcho(transcript: string): string {
  return formatVoiceTranscriptEchoChunks(transcript)[0]!;
}
