import assert from "node:assert/strict";
import * as fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { describe, it } from "node:test";
import { MAX_AUDIO_BYTES } from "../../../extensions/shared/chat/chat-attachments.ts";
import {
  extractAudioDurationSec,
  isAllowedBrowserVoiceMimeType,
  MAX_VOICE_DURATION_SEC,
  normalizeAudioMimeType,
  resolveVoiceSttConfig,
  sanitizeVoiceSttError,
  transcribeVoiceAudio,
  validateBrowserVoiceUpload,
} from "../../../extensions/pidash/discord-voice.ts";
import {
  createVoiceSessionTokenStore,
  createVoiceTranscribeRouter,
  VOICE_TOKEN_HEADER,
  VOICE_TRANSCRIBE_ROUTE,
} from "../../../extensions/pidash/voice-route.ts";
import { createPidashApiRouter, type PidashApiDeps } from "../../../scripts/pidash-api.ts";
import type { PiClient } from "../../../scripts/pidash-session-state.ts";
import {
  clampVoiceDurationSec,
  formatVoiceDuration,
  getVoiceCapabilityState,
  insertTranscriptIntoPrompt,
  pickSupportedVoiceMimeType,
  resolveVoiceUploadMimeType,
} from "../../../extensions/pidash/pidash-ui/src/lib/voice-input.ts";
import { makeTempDir } from "../helpers/temp-dirs.js";

interface MockResponse {
  statusCode: number;
  headers: Record<string, string>;
  bodyText: string;
  json: () => any;
}

const VALID_TEST_TOKEN = "a".repeat(64);
const allowAllTokens = (token: string | undefined) => token === VALID_TEST_TOKEN;

function buildMinimalOggOpusBuffer(durationSec: number): Buffer {
  // Page 0: OpusHead identification header (granule 0)
  const opusHead = Buffer.from("OpusHead\x01\x01\x00\x00\x80\xbb\x00\x00\x00\x00\x00", "latin1");
  const page0 = Buffer.alloc(27 + 1 + opusHead.length);
  page0.write("OggS", 0, "ascii");
  page0.writeBigInt64LE(0n, 6);
  page0[26] = 1;
  page0[27] = opusHead.length;
  opusHead.copy(page0, 28);

  // Page 1: audio data page with granule position = durationSec * 48000
  const payload = Buffer.from("opus-frame");
  const page1 = Buffer.alloc(27 + 1 + payload.length);
  page1.write("OggS", 0, "ascii");
  page1.writeBigInt64LE(BigInt(Math.round(durationSec * 48_000)), 6);
  page1[26] = 1;
  page1[27] = payload.length;
  payload.copy(page1, 28);

  return Buffer.concat([page0, page1]);
}

function buildMinimalMp4Buffer(durationSec: number): Buffer {
  const timescale = 1000;
  const mvhd = Buffer.alloc(28);
  mvhd.writeUInt32BE(28, 0);
  mvhd.write("mvhd", 4, "ascii");
  mvhd[8] = 0; // version 0
  mvhd.writeUInt32BE(timescale, 20);
  mvhd.writeUInt32BE(Math.round(durationSec * timescale), 24);

  const moov = Buffer.alloc(8 + mvhd.length);
  moov.writeUInt32BE(moov.length, 0);
  moov.write("moov", 4, "ascii");
  mvhd.copy(moov, 8);
  return moov;
}

function buildMinimalWebmClusterBuffer(durationSec: number): Buffer {
  // EBML header (0x1A45DFA3, size 0 -> 0x80)
  const ebmlHeader = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x80]);
  // Cluster (0x1F43B675) containing Timestamp (0xE7, size 4 -> 0x84, ms uint32 BE)
  const tsVal = Buffer.alloc(4);
  tsVal.writeUInt32BE(Math.round(durationSec * 1000), 0);
  const tsElem = Buffer.concat([Buffer.from([0xe7, 0x84]), tsVal]);
  const cluster = Buffer.concat([
    Buffer.from([0x1f, 0x43, 0xb6, 0x75, 0x80 | tsElem.length]),
    tsElem,
  ]);
  const segment = Buffer.concat([
    Buffer.from([0x18, 0x53, 0x80, 0x67, 0x80 | cluster.length]),
    cluster,
  ]);
  return Buffer.concat([ebmlHeader, segment]);
}

function invokeVoiceRoute(
  router: ReturnType<typeof createVoiceTranscribeRouter>,
  opts: {
    urlPath?: string;
    method?: string;
    remoteAddress?: string | undefined;
    host?: string;
    origin?: string;
    secFetchSite?: string;
    token?: string | null;
    contentType?: string;
    contentLength?: string;
    durationSec?: string | null;
    chunks?: Buffer[];
    stream?: Readable;
  } = {},
): Promise<{ handled: boolean; response: MockResponse }> {
  return new Promise((resolve) => {
    const headersMap: Record<string, string> = {};
    let statusCode = 0;
    let bodyText = "";
    let ended = false;

    const reqHeaders: Record<string, string> = {
      host: opts.host ?? "127.0.0.1:19190",
    };
    if (opts.origin !== undefined) reqHeaders.origin = opts.origin;
    if (opts.secFetchSite !== undefined) reqHeaders["sec-fetch-site"] = opts.secFetchSite;
    if (opts.token !== null) {
      reqHeaders[VOICE_TOKEN_HEADER] = opts.token ?? VALID_TEST_TOKEN;
    }
    if (opts.contentType !== undefined) reqHeaders["content-type"] = opts.contentType;
    if (opts.contentLength !== undefined) reqHeaders["content-length"] = opts.contentLength;
    if (opts.durationSec !== null) {
      reqHeaders["x-voice-duration-sec"] = opts.durationSec ?? "5";
    }

    const stream = opts.stream ?? Readable.from(opts.chunks ?? []);
    const req = Object.assign(stream, {
      method: opts.method ?? "POST",
      url: opts.urlPath ?? VOICE_TRANSCRIBE_ROUTE,
      headers: reqHeaders,
      socket: { remoteAddress: "remoteAddress" in opts ? opts.remoteAddress : "127.0.0.1" },
    }) as unknown as IncomingMessage;

    const res = {
      get writableEnded() {
        return ended;
      },
      setHeader(name: string, value: string | number | readonly string[]) {
        headersMap[name.toLowerCase()] = String(value);
      },
      writeHead(code: number, hdrs?: Record<string, string>) {
        statusCode = code;
        if (hdrs) {
          for (const [k, v] of Object.entries(hdrs)) {
            headersMap[k.toLowerCase()] = String(v);
          }
        }
      },
      end(chunk?: string | Buffer) {
        if (chunk !== undefined) bodyText += String(chunk);
        ended = true;
        resolve({
          handled: true,
          response: {
            statusCode,
            headers: headersMap,
            bodyText,
            json: () => JSON.parse(bodyText),
          },
        });
      },
    } as unknown as ServerResponse;

    const urlPath = opts.urlPath ?? VOICE_TRANSCRIBE_ROUTE;
    const handled = router(new URL(urlPath, "http://127.0.0.1:19190"), req, res);
    if (!handled) {
      resolve({
        handled: false,
        response: { statusCode: 0, headers: headersMap, bodyText: "", json: () => null },
      });
    }
  });
}

function invokeApiRouter(
  router: ReturnType<typeof createPidashApiRouter>,
  opts: { urlPath: string; remoteAddress?: string; host?: string },
): Promise<MockResponse> {
  return new Promise((resolve) => {
    const headersMap: Record<string, string> = {};
    let statusCode = 0;
    let bodyText = "";
    let ended = false;
    const req = {
      method: "GET",
      url: opts.urlPath,
      headers: { host: opts.host ?? "127.0.0.1:19190" },
      socket: { remoteAddress: opts.remoteAddress ?? "127.0.0.1" },
    } as unknown as IncomingMessage;
    const res = {
      get writableEnded() {
        return ended;
      },
      setHeader(name: string, value: string | number | readonly string[]) {
        headersMap[name.toLowerCase()] = String(value);
      },
      writeHead(code: number, hdrs?: Record<string, string>) {
        statusCode = code;
        if (hdrs) {
          for (const [k, v] of Object.entries(hdrs)) headersMap[k.toLowerCase()] = String(v);
        }
      },
      end(chunk?: string | Buffer) {
        if (chunk !== undefined) bodyText += String(chunk);
        ended = true;
        resolve({ statusCode, headers: headersMap, bodyText, json: () => JSON.parse(bodyText) });
      },
    } as unknown as ServerResponse;
    router(new URL(opts.urlPath, "http://127.0.0.1:19190"), req, res);
  });
}

describe("browser voice upload validation", () => {
  it("normalizes MIME types by stripping codec parameters", () => {
    assert.equal(normalizeAudioMimeType("AUDIO/WEBM; codecs=opus"), "audio/webm");
    assert.equal(normalizeAudioMimeType("audio/mp4;codecs=mp4a.40.2"), "audio/mp4");
  });

  it("allows supported browser audio MIME types", () => {
    assert.equal(isAllowedBrowserVoiceMimeType("audio/webm;codecs=opus"), true);
    assert.equal(isAllowedBrowserVoiceMimeType("audio/ogg"), true);
    assert.equal(isAllowedBrowserVoiceMimeType("audio/mp4;codecs=mp4a.40.2"), true);
  });

  it("rejects video/webm as unsupported browser audio MIME", () => {
    const res = validateBrowserVoiceUpload({ contentType: "video/webm", sizeBytes: 128 });
    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.equal(res.status, 415);
    assert.equal(res.code, "unsupported-mime");
  });

  it("rejects empty audio uploads with HTTP 400", () => {
    const res = validateBrowserVoiceUpload({ contentType: "audio/webm", sizeBytes: 0 });
    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.equal(res.status, 400);
    assert.equal(res.code, "empty-audio");
  });

  it("rejects oversized audio uploads with HTTP 413", () => {
    const res = validateBrowserVoiceUpload({
      contentType: "audio/ogg",
      sizeBytes: MAX_AUDIO_BYTES + 1,
    });
    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.equal(res.status, 413);
    assert.equal(res.code, "too-large");
  });

  it("rejects recordings exceeding MAX_VOICE_DURATION_SEC with HTTP 400", () => {
    const res = validateBrowserVoiceUpload({
      contentType: "audio/mp4",
      sizeBytes: 2048,
      durationSec: MAX_VOICE_DURATION_SEC + 1,
    });
    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.equal(res.status, 400);
    assert.equal(res.code, "invalid-duration");
  });

  it("maps valid audio/mp4 browser upload to voice-note.mp4", () => {
    const res = validateBrowserVoiceUpload({
      contentType: "audio/mp4;codecs=mp4a.40.2",
      sizeBytes: 1024,
      durationSec: 12,
    });
    assert.deepEqual(res, {
      ok: true,
      mimeType: "audio/mp4",
      filename: "voice-note.mp4",
    });
  });

  it("extracts Ogg Opus duration from granule position", () => {
    const ogg = buildMinimalOggOpusBuffer(360);
    assert.equal(extractAudioDurationSec(ogg, "audio/ogg"), 360);
  });

  it("extracts MP4 duration from mvhd box", () => {
    const mp4 = buildMinimalMp4Buffer(420);
    assert.equal(extractAudioDurationSec(mp4, "audio/mp4"), 420);
  });

  it("extracts WebM duration from Cluster Timestamp", () => {
    const webm = buildMinimalWebmClusterBuffer(345);
    assert.equal(extractAudioDurationSec(webm, "audio/webm"), 345);
  });

  it("sends normalized audio/webm inlineData MIME to Gemini", async () => {
    let seenMime = "";
    const config = resolveVoiceSttConfig({
      DISCORD_VOICE_STT_PROVIDER: "gemini",
      DISCORD_VOICE_STT_API_KEY: "test-gemini-webm", // pragma: allowlist secret
    });
    const result = await transcribeVoiceAudio(
      { audio: Buffer.from("webm-bytes"), filename: "voice-note.webm", contentType: "AUDIO/WEBM; codecs=opus" },
      {
        config,
        fetchImpl: async (_url, init) => {
          const parsed = JSON.parse(String(init?.body ?? "{}"));
          seenMime = parsed?.contents?.[0]?.parts?.[1]?.inlineData?.mimeType ?? "";
          return new Response(
            JSON.stringify({ candidates: [{ content: { parts: [{ text: "webm works" }] } }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      },
    );
    assert.equal(result.ok, true);
    assert.equal(seenMime, "audio/webm");
  });

  it("preserves .mp4 extension when uploading audio/mp4 to OpenAI Whisper", async () => {
    let seenFilename = "";
    const config = resolveVoiceSttConfig({
      DISCORD_VOICE_STT_PROVIDER: "openai",
      DISCORD_VOICE_STT_API_KEY: "test-openai-mp4", // pragma: allowlist secret
    });
    const result = await transcribeVoiceAudio(
      { audio: Buffer.from("mp4-bytes"), filename: "voice-note.mp4", contentType: "audio/mp4" },
      {
        config,
        fetchImpl: async (_url, init) => {
          const form = init?.body as FormData;
          seenFilename = (form.get("file") as File).name;
          return new Response(JSON.stringify({ text: "mp4 works" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      },
    );
    assert.equal(result.ok, true);
    assert.equal(seenFilename, "voice-note.mp4");
  });

  it("writes .webm temp file for local CLI backend", async () => {
    const tempDir = makeTempDir("voice-cli-webm-");
    let seenTempPath = "";
    const config = resolveVoiceSttConfig({
      DISCORD_VOICE_STT_CMD: "whisper-cli -f {file}",
    });
    const result = await transcribeVoiceAudio(
      { audio: Buffer.from("webm-data"), filename: "voice-note.webm", contentType: "audio/webm" },
      {
        config,
        tempDir,
        execFileImpl: async (_file, args) => {
          seenTempPath = args[1]!;
          return { stdout: "cli webm ok", stderr: "" };
        },
      },
    );
    assert.equal(result.ok, true);
    assert.ok(seenTempPath.endsWith(".webm"));
    assert.equal(fs.existsSync(seenTempPath), false);
  });

  it("redacts API keys in sanitizeVoiceSttError", () => {
    const remoteErr = sanitizeVoiceSttError(
      {
        ok: false,
        code: "invalid-config",
        error: "Bad key sk-secret-12345", // pragma: allowlist secret
      },
      { remoteCaller: true },
    );
    assert.equal(remoteErr.status, 503);
    assert.ok(!remoteErr.error.includes("sk-secret-12345"));
  });

  it("redacts local filesystem paths in sanitizeVoiceSttError for remote callers", () => {
    const remoteErr = sanitizeVoiceSttError(
      {
        ok: false,
        code: "invalid-config",
        error: "Failed reading /home/alice/.pi/discord.env",
      },
      { remoteCaller: true },
    );
    assert.equal(remoteErr.status, 503);
    assert.ok(!remoteErr.error.includes("/home/alice"));
    assert.ok(!remoteErr.error.includes("discord.env"));
  });
});

describe("voice session token store", () => {
  it("restricts token store to loopback clients when bound loopback", () => {
    const store = createVoiceSessionTokenStore({ getBind: () => "127.0.0.1" });
    assert.equal(store.issue({}, "192.168.1.50"), null);
    const token = store.issue({}, "::ffff:127.0.0.1");
    assert.ok(token && token.length === 64);
    assert.equal(store.verify(token, "127.0.0.1"), true);
    assert.equal(store.verify(token, "192.168.1.50"), false);
  });

  it("issues verifiable IP-bound tokens for non-loopback LAN clients when bound 0.0.0.0", () => {
    const store = createVoiceSessionTokenStore({ getBind: () => "0.0.0.0" });
    const wsLan = {};
    const token = store.issue(wsLan, "::ffff:192.168.1.50");
    assert.ok(token && token.length === 64);
    assert.equal(store.verify(token, "192.168.1.50"), true);
    assert.equal(store.verify(token, "192.168.1.99"), false);
    assert.equal(store.verify(token, "127.0.0.1"), false);
  });

  it("issues verifiable IP-bound tokens when bound to a concrete LAN IP", () => {
    const store = createVoiceSessionTokenStore({ getBind: () => "192.168.1.10" });
    const token = store.issue({}, "192.168.1.50");
    assert.ok(token && token.length === 64);
    assert.equal(store.verify(token, "192.168.1.50"), true);
    assert.equal(store.verify(token, "192.168.1.99"), false);
  });

  it("rejects token issuance when remote address is missing", () => {
    const store = createVoiceSessionTokenStore({ getBind: () => "0.0.0.0" });
    assert.equal(store.issue({}, undefined), null);
  });

  it("revokes session token when WebSocket disconnects", () => {
    const store = createVoiceSessionTokenStore({ getBind: () => "0.0.0.0" });
    const ws = {};
    const token = store.issue(ws, "192.168.1.50");
    assert.equal(store.verify(token ?? undefined, "192.168.1.50"), true);
    store.revoke(ws);
    assert.equal(store.verify(token ?? undefined, "192.168.1.50"), false);
  });
});

describe("POST /api/voice/transcribe route", () => {
  it("ignores unrelated routes", async () => {
    const router = createVoiceTranscribeRouter({ getPort: () => 19190, verifyToken: allowAllTokens });
    const { handled } = await invokeVoiceRoute(router, { urlPath: "/api/other" });
    assert.equal(handled, false);
  });

  it("rejects non-loopback clients when daemon bind is loopback", async () => {
    const router = createVoiceTranscribeRouter({
      getPort: () => 19190,
      getBind: () => "127.0.0.1",
      verifyToken: allowAllTokens,
    });
    const { response } = await invokeVoiceRoute(router, {
      remoteAddress: "192.168.1.44",
      host: "127.0.0.1:19190",
      contentType: "audio/webm",
      chunks: [Buffer.from("abc")],
    });
    assert.equal(response.statusCode, 403);
    assert.equal(response.json().ok, false);
  });

  it("rejects non-loopback Host header when daemon bind is loopback", async () => {
    const router = createVoiceTranscribeRouter({
      getPort: () => 19190,
      getBind: () => "127.0.0.1",
      verifyToken: allowAllTokens,
    });
    const { response } = await invokeVoiceRoute(router, {
      remoteAddress: "127.0.0.1",
      host: "192.168.1.10:19190",
      contentType: "audio/webm",
      chunks: [Buffer.from("abc")],
    });
    assert.equal(response.statusCode, 403);
  });

  it("rejects non-loopback Origin header when daemon bind is loopback", async () => {
    const router = createVoiceTranscribeRouter({
      getPort: () => 19190,
      getBind: () => "127.0.0.1",
      verifyToken: allowAllTokens,
    });
    const { response } = await invokeVoiceRoute(router, {
      remoteAddress: "127.0.0.1",
      host: "127.0.0.1:19190",
      origin: "https://192.168.1.10:19190",
      contentType: "audio/webm",
      chunks: [Buffer.from("abc")],
    });
    assert.equal(response.statusCode, 403);
  });

  it("transcribes audio for LAN clients on bind 0.0.0.0 with matching credentials", async () => {
    const store = createVoiceSessionTokenStore({ getBind: () => "0.0.0.0" });
    const lanWs = {};
    const lanToken = store.issue(lanWs, "192.168.1.50")!;
    const router = createVoiceTranscribeRouter({
      getPort: () => 19190,
      getBind: () => "0.0.0.0",
      verifyToken: (token, remote) => store.verify(token, remote),
      resolveConfig: () =>
        resolveVoiceSttConfig({
          DISCORD_VOICE_STT_PROVIDER: "openai",
          DISCORD_VOICE_STT_API_KEY: "test-key", // pragma: allowlist secret
        }),
      fetchImpl: async () =>
        new Response(JSON.stringify({ text: "hello from lan" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    const { response } = await invokeVoiceRoute(router, {
      remoteAddress: "192.168.1.50",
      host: "192.168.1.10:19190",
      origin: "https://192.168.1.10:19190",
      token: lanToken,
      contentType: "audio/webm;codecs=opus",
      durationSec: "3",
      chunks: [Buffer.from("webm-lan-bytes")],
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { ok: true, transcript: "hello from lan" });
  });

  it("transcribes audio for LAN clients on concrete LAN IP bind", async () => {
    const store = createVoiceSessionTokenStore({ getBind: () => "192.168.1.10" });
    const lanToken = store.issue({}, "192.168.1.50")!;
    const router = createVoiceTranscribeRouter({
      getPort: () => 19190,
      getBind: () => "192.168.1.10",
      verifyToken: (token, remote) => store.verify(token, remote),
      resolveConfig: () =>
        resolveVoiceSttConfig({
          DISCORD_VOICE_STT_PROVIDER: "openai",
          DISCORD_VOICE_STT_API_KEY: "test-key", // pragma: allowlist secret
        }),
      fetchImpl: async () =>
        new Response(JSON.stringify({ text: "hello from concrete lan" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    const { response } = await invokeVoiceRoute(router, {
      remoteAddress: "192.168.1.50",
      host: "192.168.1.10:19190",
      origin: "https://192.168.1.10:19190",
      token: lanToken,
      contentType: "audio/mp4",
      durationSec: "2",
      chunks: [Buffer.from("mp4-lan-bytes")],
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { ok: true, transcript: "hello from concrete lan" });
  });

  it("rejects cross-IP session token on LAN bind with HTTP 401", async () => {
    const store = createVoiceSessionTokenStore({ getBind: () => "0.0.0.0" });
    const lanToken = store.issue({}, "192.168.1.50")!;
    const router = createVoiceTranscribeRouter({
      getPort: () => 19190,
      getBind: () => "0.0.0.0",
      verifyToken: (token, remote) => store.verify(token, remote),
      resolveConfig: () =>
        resolveVoiceSttConfig({
          DISCORD_VOICE_STT_PROVIDER: "openai",
          DISCORD_VOICE_STT_API_KEY: "test-key", // pragma: allowlist secret
        }),
    });
    const { response } = await invokeVoiceRoute(router, {
      remoteAddress: "192.168.1.99",
      host: "192.168.1.10:19190",
      origin: "https://192.168.1.10:19190",
      token: lanToken,
      contentType: "audio/webm",
      chunks: [Buffer.from("abc")],
    });
    assert.equal(response.statusCode, 401);
    assert.equal(response.json().ok, false);
  });

  it("rejects DNS-rebinding Host headers", async () => {
    const router = createVoiceTranscribeRouter({
      getPort: () => 19190,
      getBind: () => "0.0.0.0",
      verifyToken: allowAllTokens,
    });
    const { response } = await invokeVoiceRoute(router, {
      host: "evil.example.com:19190",
      contentType: "audio/webm",
      chunks: [Buffer.from("abc")],
    });
    assert.equal(response.statusCode, 403);
  });

  it("rejects cross-origin Origin headers on LAN bind with HTTP 403", async () => {
    const router = createVoiceTranscribeRouter({
      getPort: () => 19190,
      getBind: () => "0.0.0.0",
      verifyToken: allowAllTokens,
    });
    const { response } = await invokeVoiceRoute(router, {
      remoteAddress: "192.168.1.50",
      host: "192.168.1.10:19190",
      origin: "https://attacker.example",
      contentType: "audio/webm",
      chunks: [Buffer.from("abc")],
    });
    assert.equal(response.statusCode, 403);
  });

  it("rejects spoofed remote loopback Origin on LAN bind with HTTP 403", async () => {
    const router = createVoiceTranscribeRouter({
      getPort: () => 19190,
      getBind: () => "0.0.0.0",
      verifyToken: allowAllTokens,
    });
    const { response } = await invokeVoiceRoute(router, {
      remoteAddress: "192.168.1.50",
      host: "192.168.1.10:19190",
      origin: "http://localhost:19190",
      contentType: "audio/webm",
      chunks: [Buffer.from("abc")],
    });
    assert.equal(response.statusCode, 403);
  });

  it("rejects cross-site Sec-Fetch-Site requests", async () => {
    const router = createVoiceTranscribeRouter({ getPort: () => 19190, verifyToken: allowAllTokens });
    const { response } = await invokeVoiceRoute(router, {
      secFetchSite: "cross-site",
      contentType: "audio/webm",
      chunks: [Buffer.from("abc")],
    });
    assert.equal(response.statusCode, 403);
  });

  it("rejects GET requests with HTTP 405", async () => {
    const router = createVoiceTranscribeRouter({ getPort: () => 19190, verifyToken: allowAllTokens });
    const { response } = await invokeVoiceRoute(router, { method: "GET" });
    assert.equal(response.statusCode, 405);
    assert.equal(response.headers.allow, "POST");
  });

  it("rejects unauthenticated requests missing session token with HTTP 401", async () => {
    const router = createVoiceTranscribeRouter({
      getPort: () => 19190,
      verifyToken: allowAllTokens,
      resolveConfig: () =>
        resolveVoiceSttConfig({
          DISCORD_VOICE_STT_PROVIDER: "openai",
          DISCORD_VOICE_STT_API_KEY: "test-key", // pragma: allowlist secret
        }),
    });
    const { response } = await invokeVoiceRoute(router, {
      token: null,
      contentType: "audio/webm",
      chunks: [Buffer.from("abc")],
    });
    assert.equal(response.statusCode, 401);
    assert.equal(response.json().ok, false);
  });

  it("rejects wrong session token with HTTP 401", async () => {
    const router = createVoiceTranscribeRouter({
      getPort: () => 19190,
      verifyToken: allowAllTokens,
      resolveConfig: () =>
        resolveVoiceSttConfig({
          DISCORD_VOICE_STT_PROVIDER: "openai",
          DISCORD_VOICE_STT_API_KEY: "test-key", // pragma: allowlist secret
        }),
    });
    const { response } = await invokeVoiceRoute(router, {
      token: "b".repeat(64),
      contentType: "audio/webm",
      chunks: [Buffer.from("abc")],
    });
    assert.equal(response.statusCode, 401);
    assert.equal(response.json().ok, false);
  });

  it("returns HTTP 503 when STT is unconfigured despite ambient OS API keys", async () => {
    const emptyHome = makeTempDir("voice-route-unconfigured-");
    const router = createVoiceTranscribeRouter({
      getPort: () => 19190,
      verifyToken: allowAllTokens,
      homeDir: emptyHome,
      env: {
        HOME: emptyHome,
        OPENAI_API_KEY: "ambient-openai-secret", // pragma: allowlist secret
        GEMINI_API_KEY: "ambient-gemini-secret", // pragma: allowlist secret
        GOOGLE_API_KEY: "ambient-google-secret", // pragma: allowlist secret
      },
    });
    const { response } = await invokeVoiceRoute(router, {
      contentType: "audio/webm",
      chunks: [Buffer.from("audio-bytes")],
    });
    assert.equal(response.statusCode, 503);
    assert.equal(response.json().ok, false);
    assert.ok(!response.bodyText.includes("ambient-openai-secret"));
    assert.ok(!response.bodyText.includes("ambient-gemini-secret"));
  });

  it("returns HTTP 400 when X-Voice-Duration-Sec header is missing", async () => {
    const router = createVoiceTranscribeRouter({
      getPort: () => 19190,
      verifyToken: allowAllTokens,
      resolveConfig: () =>
        resolveVoiceSttConfig({
          DISCORD_VOICE_STT_PROVIDER: "openai",
          DISCORD_VOICE_STT_API_KEY: "test-key", // pragma: allowlist secret
        }),
    });
    const { response } = await invokeVoiceRoute(router, {
      contentType: "audio/webm",
      durationSec: null,
      chunks: [Buffer.from("audio")],
    });
    assert.equal(response.statusCode, 400);
    assert.equal(response.json().ok, false);
  });

  it("returns HTTP 415 for unsupported Content-Type", async () => {
    const router = createVoiceTranscribeRouter({
      getPort: () => 19190,
      verifyToken: allowAllTokens,
      resolveConfig: () =>
        resolveVoiceSttConfig({
          DISCORD_VOICE_STT_PROVIDER: "openai",
          DISCORD_VOICE_STT_API_KEY: "test-key", // pragma: allowlist secret
        }),
    });
    const { response } = await invokeVoiceRoute(router, {
      contentType: "application/octet-stream",
      chunks: [Buffer.from("audio")],
    });
    assert.equal(response.statusCode, 415);
    assert.equal(response.json().ok, false);
  });

  it("returns HTTP 400 when X-Voice-Duration-Sec exceeds limit", async () => {
    const router = createVoiceTranscribeRouter({
      getPort: () => 19190,
      verifyToken: allowAllTokens,
      maxDurationSec: 60,
      resolveConfig: () =>
        resolveVoiceSttConfig({
          DISCORD_VOICE_STT_PROVIDER: "openai",
          DISCORD_VOICE_STT_API_KEY: "test-key", // pragma: allowlist secret
        }),
    });
    const { response } = await invokeVoiceRoute(router, {
      contentType: "audio/webm",
      durationSec: "61",
      chunks: [Buffer.from("audio")],
    });
    assert.equal(response.statusCode, 400);
    assert.equal(response.json().ok, false);
  });

  it("rejects long Ogg Opus recordings when caller underreports X-Voice-Duration-Sec", async () => {
    const router = createVoiceTranscribeRouter({
      getPort: () => 19190,
      verifyToken: allowAllTokens,
      maxDurationSec: 300,
      resolveConfig: () =>
        resolveVoiceSttConfig({
          DISCORD_VOICE_STT_PROVIDER: "openai",
          DISCORD_VOICE_STT_API_KEY: "test-key", // pragma: allowlist secret
        }),
    });
    const { response } = await invokeVoiceRoute(router, {
      contentType: "audio/ogg;codecs=opus",
      durationSec: "5",
      chunks: [buildMinimalOggOpusBuffer(360)],
    });
    assert.equal(response.statusCode, 400);
    assert.equal(response.json().ok, false);
  });

  it("returns HTTP 400 when uploaded audio body is empty", async () => {
    const router = createVoiceTranscribeRouter({
      getPort: () => 19190,
      verifyToken: allowAllTokens,
      resolveConfig: () =>
        resolveVoiceSttConfig({
          DISCORD_VOICE_STT_PROVIDER: "openai",
          DISCORD_VOICE_STT_API_KEY: "test-key", // pragma: allowlist secret
        }),
    });
    const { response } = await invokeVoiceRoute(router, {
      contentType: "audio/webm",
      chunks: [],
    });
    assert.equal(response.statusCode, 400);
    assert.equal(response.json().ok, false);
  });

  it("returns HTTP 413 when streamed body exceeds maxAudioBytes", async () => {
    const router = createVoiceTranscribeRouter({
      getPort: () => 19190,
      verifyToken: allowAllTokens,
      maxAudioBytes: 32,
      resolveConfig: () =>
        resolveVoiceSttConfig({
          DISCORD_VOICE_STT_PROVIDER: "openai",
          DISCORD_VOICE_STT_API_KEY: "test-key", // pragma: allowlist secret
        }),
    });
    const { response } = await invokeVoiceRoute(router, {
      contentType: "audio/webm",
      chunks: [Buffer.alloc(20, 1), Buffer.alloc(20, 2)],
    });
    assert.equal(response.statusCode, 413);
    assert.equal(response.headers.connection, "close");
    assert.equal(response.json().ok, false);
  });

  it("returns HTTP 408 on stalled upload without leaking concurrency slot", async () => {
    const router = createVoiceTranscribeRouter({
      getPort: () => 19190,
      verifyToken: allowAllTokens,
      maxConcurrent: 1,
      uploadTimeoutMs: 30,
      resolveConfig: () =>
        resolveVoiceSttConfig({
          DISCORD_VOICE_STT_PROVIDER: "openai",
          DISCORD_VOICE_STT_API_KEY: "test-key", // pragma: allowlist secret
        }),
      transcribeImpl: async () => ({ ok: true, transcript: "recovered", backend: "http" }),
    });

    const stalled = new PassThrough();
    const timeoutRes = await invokeVoiceRoute(router, {
      contentType: "audio/webm",
      stream: stalled,
    });
    assert.equal(timeoutRes.response.statusCode, 408);

    const followUp = await invokeVoiceRoute(router, {
      contentType: "audio/webm",
      chunks: [Buffer.from("ok")],
    });
    assert.equal(followUp.response.statusCode, 200);
    assert.equal(followUp.response.json().transcript, "recovered");
  });

  it("transcribes audio/webm using discord.env ${VAR} expansion", async () => {
    const homeDir = makeTempDir("voice-route-env-");
    fs.mkdirSync(path.join(homeDir, ".pi"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, ".pi", "discord.env"),
      [
        "DISCORD_VOICE_STT_PROVIDER=gemini",
        "DISCORD_VOICE_STT_API_KEY=${GEMINI_API_KEY}",
        "DISCORD_VOICE_STT_MODEL=gemini-2.5-flash",
      ].join("\n"),
      "utf8",
    );

    const secretKey = "gemini-route-secret-token"; // pragma: allowlist secret
    let seenHeaderKey = "";
    const router = createVoiceTranscribeRouter({
      getPort: () => 19190,
      verifyToken: allowAllTokens,
      homeDir,
      env: { HOME: homeDir, GEMINI_API_KEY: secretKey },
      fetchImpl: async (_url, init) => {
        seenHeaderKey = (init?.headers as Record<string, string>)?.["x-goog-api-key"] ?? "";
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: "run the build checks" }] } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const { response } = await invokeVoiceRoute(router, {
      contentType: "audio/webm;codecs=opus",
      durationSec: "4",
      chunks: [Buffer.from("fake-webm-audio")],
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { ok: true, transcript: "run the build checks" });
    assert.equal(seenHeaderKey, secretKey);
    assert.ok(!response.bodyText.includes(secretKey));
  });

  it("redacts upstream error details on HTTP 502 over LAN", async () => {
    const secretKey = "openai-secret-never-return"; // pragma: allowlist secret
    const router = createVoiceTranscribeRouter({
      getPort: () => 19190,
      getBind: () => "0.0.0.0",
      verifyToken: allowAllTokens,
      resolveConfig: () =>
        resolveVoiceSttConfig({
          DISCORD_VOICE_STT_PROVIDER: "openai",
          DISCORD_VOICE_STT_API_KEY: secretKey,
        }),
      fetchImpl: async () =>
        new Response(`Invalid token ${secretKey} at /srv/internal/whisper`, { status: 401 }),
    });

    const { response } = await invokeVoiceRoute(router, {
      remoteAddress: "192.168.1.50",
      host: "192.168.1.10:19190",
      origin: "https://192.168.1.10:19190",
      contentType: "audio/ogg;codecs=opus",
      chunks: [Buffer.from("ogg-bytes")],
    });
    assert.equal(response.statusCode, 502);
    assert.equal(response.json().ok, false);
    assert.ok(!response.bodyText.includes(secretKey));
    assert.ok(!response.bodyText.includes("/srv/internal/whisper"));
  });

  it("rejects excess concurrent requests with HTTP 429", async () => {
    let releaseFirst: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const router = createVoiceTranscribeRouter({
      getPort: () => 19190,
      verifyToken: allowAllTokens,
      maxConcurrent: 1,
      resolveConfig: () =>
        resolveVoiceSttConfig({
          DISCORD_VOICE_STT_PROVIDER: "openai",
          DISCORD_VOICE_STT_API_KEY: "test-key", // pragma: allowlist secret
        }),
      transcribeImpl: async () => {
        await gate;
        return { ok: true, transcript: "first done", backend: "http" };
      },
    });

    const firstPromise = invokeVoiceRoute(router, {
      contentType: "audio/webm",
      chunks: [Buffer.from("a")],
    });
    const secondResult = await invokeVoiceRoute(router, {
      contentType: "audio/webm",
      chunks: [Buffer.from("b")],
    });
    assert.equal(secondResult.response.statusCode, 429);

    releaseFirst!();
    const firstResult = await firstPromise;
    assert.equal(firstResult.response.statusCode, 200);
    assert.equal(firstResult.response.json().transcript, "first done");
  });
});

describe("standalone voiceSttConfigured on /api/discord", () => {
  function makeStandaloneRouter() {
    const tmpRoot = makeTempDir("pidash-api-standalone-stt-");
    const homeDir = path.join(tmpRoot, "home");
    fs.mkdirSync(path.join(homeDir, ".pi"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, ".pi", "discord.env"),
      [
        "DISCORD_VOICE_STT_PROVIDER=gemini",
        "DISCORD_VOICE_STT_API_KEY=${GEMINI_API_KEY}",
        "DISCORD_VOICE_STT_MODEL=gemini-2.5-flash",
      ].join("\n"),
      "utf8",
    );
    const deps: PidashApiDeps = {
      getPort: () => 19190,
      getBind: () => "0.0.0.0",
      getPiClients: () => new Map<string, PiClient>(),
      getBrowserCount: () => 1,
      getAsyncAgents: () => [],
      defaultCwd: tmpRoot,
      homeDir,
      env: { HOME: homeDir, GEMINI_API_KEY: "standalone-gemini-secret" }, // pragma: allowlist secret
    };
    return createPidashApiRouter(deps);
  }

  it("exposes voiceSttConfigured on /api/discord when STT is configured without a Discord bot", async () => {
    const router = makeStandaloneRouter();
    const localRes = await invokeApiRouter(router, { urlPath: "/api/discord" });
    assert.equal(localRes.statusCode, 200);
    assert.equal(localRes.json().enabled, false);
    assert.equal(localRes.json().voiceSttConfigured, true);
    assert.equal(localRes.json().voiceSttModel, "gemini-2.5-flash");
    assert.ok(!localRes.bodyText.includes("standalone-gemini-secret"));
  });

  it("exposes voiceSttModel on /api/discord for LAN callers when bound to 0.0.0.0 without leaking API keys", async () => {
    const router = makeStandaloneRouter();
    const remoteRes = await invokeApiRouter(router, {
      urlPath: "/api/discord",
      remoteAddress: "192.168.1.50",
      host: "192.168.1.10:19190",
    });
    assert.equal(remoteRes.statusCode, 200);
    assert.equal(remoteRes.json().voiceSttConfigured, true);
    assert.equal(remoteRes.json().voiceSttModel, "gemini-2.5-flash");
    assert.ok(!remoteRes.bodyText.includes("standalone-gemini-secret"));
  });
});

describe("InputBar voice input helpers", () => {
  it("picks the first supported MediaRecorder MIME type", () => {
    const picked = pickSupportedVoiceMimeType((mime) => mime === "audio/mp4");
    assert.equal(picked, "audio/mp4");
  });

  it("resolves normalized upload MIME from blob or recorder type", () => {
    assert.equal(resolveVoiceUploadMimeType("audio/ogg; codecs=opus", null, null), "audio/ogg");
    assert.equal(resolveVoiceUploadMimeType("", "audio/mp4;codecs=mp4a.40.2", null), "audio/mp4");
    assert.equal(resolveVoiceUploadMimeType("", "", null), "audio/webm");
  });

  it("hides mic control when voice STT is unconfigured", () => {
    assert.deepEqual(
      getVoiceCapabilityState({
        voiceInputEnabled: false,
        hasMediaDevices: true,
        hasMediaRecorder: true,
      }),
      { visible: false, enabled: false },
    );
  });

  it("hides mic control when browser lacks MediaDevices or MediaRecorder", () => {
    assert.deepEqual(
      getVoiceCapabilityState({
        voiceInputEnabled: true,
        hasMediaDevices: false,
        hasMediaRecorder: true,
      }),
      { visible: false, enabled: false },
    );
    assert.deepEqual(
      getVoiceCapabilityState({
        voiceInputEnabled: true,
        hasMediaDevices: true,
        hasMediaRecorder: false,
      }),
      { visible: false, enabled: false },
    );
  });

  it("enables mic control when STT with MediaRecorder is available", () => {
    assert.deepEqual(
      getVoiceCapabilityState({
        voiceInputEnabled: true,
        hasMediaDevices: true,
        hasMediaRecorder: true,
      }),
      { visible: true, enabled: true },
    );
  });

  it("clamps elapsed recording duration to MAX_VOICE_DURATION_SEC on auto-stop jitter", () => {
    assert.equal(clampVoiceDurationSec(0), 0);
    assert.equal(clampVoiceDurationSec(4_900), 4);
    assert.equal(clampVoiceDurationSec(300_600), MAX_VOICE_DURATION_SEC);
  });

  it("formats recording durations as mm:ss", () => {
    assert.equal(formatVoiceDuration(0), "0:00");
    assert.equal(formatVoiceDuration(9), "0:09");
    assert.equal(formatVoiceDuration(125), "2:05");
  });

  it("inserts transcript cleanly with spacing around existing prompt text", () => {
    assert.deepEqual(insertTranscriptIntoPrompt("", "  hello world  "), {
      value: "hello world",
      cursorPos: 11,
    });
    assert.deepEqual(insertTranscriptIntoPrompt("Fix", "the bug", 3, 3), {
      value: "Fix the bug",
      cursorPos: 11,
    });
    assert.deepEqual(insertTranscriptIntoPrompt("Fix bug", "the", 4, 4), {
      value: "Fix the bug",
      cursorPos: 7,
    });
  });
});
