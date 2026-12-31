import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { PassThrough, Readable } from "node:stream";
import { describe, it } from "node:test";
import {
  extractAudioDurationSec,
  resolveVoiceSttConfig,
  sanitizeVoiceSttError,
} from "../../../extensions/pidash/discord-voice.ts";
import {
  createVoiceSessionTokenStore,
  createVoiceTranscribeRouter,
  VOICE_TOKEN_HEADER,
  VOICE_TRANSCRIBE_ROUTE,
} from "../../../extensions/pidash/voice-route.ts";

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

describe("browser voice upload validation", () => {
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
  it("issues verifiable IP-bound tokens for non-loopback LAN clients when bound 0.0.0.0", () => {
    const store = createVoiceSessionTokenStore({ getBind: () => "0.0.0.0" });
    const wsLan = {};
    const token = store.issue(wsLan, "::ffff:192.168.1.50");
    assert.ok(token && token.length === 64);
    assert.equal(store.verify(token, "192.168.1.50"), true);
    assert.equal(store.verify(token, "192.168.1.99"), false);
    assert.equal(store.verify(token, "127.0.0.1"), false);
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
