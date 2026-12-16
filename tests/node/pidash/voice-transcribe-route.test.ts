import assert from "node:assert/strict";
import * as fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as path from "node:path";
import { Readable } from "node:stream";
import { describe, it } from "node:test";
import { MAX_AUDIO_BYTES } from "../../../extensions/shared/chat/chat-attachments.ts";
import {
  isAllowedBrowserVoiceMimeType,
  MAX_VOICE_DURATION_SEC,
  normalizeAudioMimeType,
  resolveVoiceSttConfig,
  sanitizeVoiceSttError,
  transcribeVoiceAudio,
  validateBrowserVoiceUpload,
} from "../../../extensions/pidash/discord-voice.ts";
import {
  createVoiceTranscribeRouter,
  VOICE_TRANSCRIBE_ROUTE,
} from "../../../extensions/pidash/voice-route.ts";
import { createPidashApiRouter, type PidashApiDeps } from "../../../scripts/pidash-api.ts";
import type { PiClient } from "../../../scripts/pidash-session-state.ts";
import {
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

function invokeVoiceRoute(
  router: ReturnType<typeof createVoiceTranscribeRouter>,
  opts: {
    urlPath?: string;
    method?: string;
    remoteAddress?: string | undefined;
    host?: string;
    origin?: string;
    secFetchSite?: string;
    contentType?: string;
    contentLength?: string;
    durationSec?: string;
    chunks?: Buffer[];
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
    if (opts.contentType !== undefined) reqHeaders["content-type"] = opts.contentType;
    if (opts.contentLength !== undefined) reqHeaders["content-length"] = opts.contentLength;
    if (opts.durationSec !== undefined) reqHeaders["x-voice-duration-sec"] = opts.durationSec;

    const stream = Readable.from(opts.chunks ?? []);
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

describe("POST /api/voice/transcribe route", () => {
  it("ignores unrelated routes", async () => {
    const router = createVoiceTranscribeRouter({ getPort: () => 19190 });
    const { handled } = await invokeVoiceRoute(router, { urlPath: "/api/other" });
    assert.equal(handled, false);
  });

  it("rejects non-loopback clients when bound loopback", async () => {
    const router = createVoiceTranscribeRouter({ getPort: () => 19190, getBind: () => "127.0.0.1" });
    const { response } = await invokeVoiceRoute(router, {
      remoteAddress: "192.168.1.44",
      host: "127.0.0.1:19190",
      contentType: "audio/webm",
      chunks: [Buffer.from("abc")],
    });
    assert.equal(response.statusCode, 403);
    assert.equal(response.json().ok, false);
  });

  it("rejects DNS-rebinding Host headers", async () => {
    const router = createVoiceTranscribeRouter({ getPort: () => 19190, getBind: () => "0.0.0.0" });
    const { response } = await invokeVoiceRoute(router, {
      host: "evil.example.com:19190",
      contentType: "audio/webm",
      chunks: [Buffer.from("abc")],
    });
    assert.equal(response.statusCode, 403);
  });

  it("rejects cross-origin Origin headers", async () => {
    const router = createVoiceTranscribeRouter({ getPort: () => 19190, getBind: () => "0.0.0.0" });
    const { response } = await invokeVoiceRoute(router, {
      remoteAddress: "192.168.1.50",
      host: "192.168.1.10:19190",
      origin: "https://attacker.example",
      contentType: "audio/webm",
      chunks: [Buffer.from("abc")],
    });
    assert.equal(response.statusCode, 403);
  });

  it("rejects cross-site Sec-Fetch-Site requests", async () => {
    const router = createVoiceTranscribeRouter({ getPort: () => 19190 });
    const { response } = await invokeVoiceRoute(router, {
      secFetchSite: "cross-site",
      contentType: "audio/webm",
      chunks: [Buffer.from("abc")],
    });
    assert.equal(response.statusCode, 403);
  });

  it("rejects GET requests with HTTP 405", async () => {
    const router = createVoiceTranscribeRouter({ getPort: () => 19190 });
    const { response } = await invokeVoiceRoute(router, { method: "GET" });
    assert.equal(response.statusCode, 405);
    assert.equal(response.headers.allow, "POST");
  });

  it("returns HTTP 503 when STT is unconfigured despite ambient OS API keys", async () => {
    const emptyHome = makeTempDir("voice-route-unconfigured-");
    const router = createVoiceTranscribeRouter({
      getPort: () => 19190,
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

  it("returns HTTP 415 for unsupported Content-Type", async () => {
    const router = createVoiceTranscribeRouter({
      getPort: () => 19190,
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

  it("returns HTTP 400 when uploaded audio body is empty", async () => {
    const router = createVoiceTranscribeRouter({
      getPort: () => 19190,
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
    assert.equal(response.json().ok, false);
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
      origin: "http://192.168.1.10:19190",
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

  it("redacts voiceSttModel on /api/discord for remote callers when Discord bot is disabled", async () => {
    const router = makeStandaloneRouter();
    const remoteRes = await invokeApiRouter(router, {
      urlPath: "/api/discord",
      remoteAddress: "192.168.1.50",
      host: "192.168.1.10:19190",
    });
    assert.equal(remoteRes.statusCode, 200);
    assert.equal(remoteRes.json().voiceSttConfigured, true);
    assert.equal(remoteRes.json().voiceSttModel, null);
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
      { visible: false, enabled: false, disabledReason: null },
    );
  });

  it("disables mic control with HTTPS hint on insecure contexts", () => {
    const state = getVoiceCapabilityState({
      voiceInputEnabled: true,
      hasMediaDevices: false,
      hasMediaRecorder: true,
      isSecureContext: false,
    });
    assert.equal(state.visible, true);
    assert.equal(state.enabled, false);
    assert.match(state.disabledReason ?? "", /HTTPS or localhost/);
  });

  it("enables mic control when STT with MediaRecorder is available", () => {
    assert.deepEqual(
      getVoiceCapabilityState({
        voiceInputEnabled: true,
        hasMediaDevices: true,
        hasMediaRecorder: true,
        isSecureContext: true,
      }),
      { visible: true, enabled: true, disabledReason: null },
    );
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
