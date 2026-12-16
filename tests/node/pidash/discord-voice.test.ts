import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
  classifyAttachment,
  MAX_AUDIO_BYTES,
} from "../../../extensions/shared/chat/chat-attachments.ts";
import {
  DEFAULT_VOICE_STT_GEMINI_MODEL,
  DEFAULT_VOICE_STT_MODEL,
  DEFAULT_VOICE_STT_URL,
  formatVoiceTranscriptEcho,
  formatVoiceTranscriptEchoChunks,
  getVoiceSttPublicStatus,
  resolveVoiceSttConfig,
  tokenizeVoiceSttCommand,
  transcribeVoiceAudio,
  validateGeminiModelId,
  validateVoiceSttUrl,
  VOICE_STT_UNCONFIGURED_HINT,
} from "../../../extensions/pidash/discord-voice.ts";
import { makeTempDir } from "../helpers/temp-dirs.js";

describe("audio attachment classification", () => {
  const base = { url: "https://cdn.discordapp.com/attachments/1/2/voice-message.ogg", size: 4096 };

  it("classifies Discord Mobile ogg opus voice messages as audio", () => {
    const plan = classifyAttachment({
      ...base,
      filename: "voice-message.ogg",
      contentType: "audio/ogg; codecs=opus",
    });
    assert.equal(plan.kind, "audio");
    if (plan.kind !== "audio") return;
    assert.equal(plan.contentType, "audio/ogg");
    assert.equal(plan.filename, "voice-message.ogg");
  });

  it("classifies supported audio extensions when contentType is absent", () => {
    for (const filename of ["clip.ogg", "clip.mp3", "clip.wav", "clip.m4a", "clip.webm"]) {
      const plan = classifyAttachment({ ...base, filename });
      assert.equal(plan.kind, "audio", `expected ${filename} to classify as audio`);
    }
  });

  it("does not misclassify video/webm as audio", () => {
    const plan = classifyAttachment({
      ...base,
      filename: "screen.webm",
      contentType: "video/webm",
    });
    assert.equal(plan.kind, "skipped-binary");
  });

  it("rejects audio attachments larger than MAX_AUDIO_BYTES as skipped-large", () => {
    const plan = classifyAttachment({
      ...base,
      filename: "huge-voice.ogg",
      contentType: "audio/ogg",
      size: MAX_AUDIO_BYTES + 1,
    });
    assert.equal(plan.kind, "skipped-large");
    if (plan.kind !== "skipped-large") return;
    assert.equal(plan.limit, MAX_AUDIO_BYTES);
  });
});

describe("voice STT config resolution and security validation", () => {
  it("resolves to unconfigured when no STT env vars are set", () => {
    const cfg = resolveVoiceSttConfig({});
    assert.equal(cfg.backend, null);
    assert.deepEqual(getVoiceSttPublicStatus(cfg), {
      voiceSttConfigured: false,
      voiceSttBackend: null,
      voiceSttModel: null,
    });
  });

  it("ignores ambient OPENAI_API_KEY when no DISCORD_VOICE_STT_* variables are set", () => {
    const cfg = resolveVoiceSttConfig({
      OPENAI_API_KEY: "ambient-openai-key", // pragma: allowlist secret
    });
    assert.equal(cfg.backend, null);
    assert.equal(cfg.apiKey, null);
    assert.equal(cfg.configError, null);
    assert.deepEqual(getVoiceSttPublicStatus(cfg), {
      voiceSttConfigured: false,
      voiceSttBackend: null,
      voiceSttModel: null,
    });
  });

  it("ignores ambient GEMINI_API_KEY or GOOGLE_API_KEY when DISCORD_VOICE_STT_* is unset", () => {
    const cfg = resolveVoiceSttConfig({
      GEMINI_API_KEY: "ambient-gemini-key", // pragma: allowlist secret
      GOOGLE_API_KEY: "ambient-google-key", // pragma: allowlist secret
    });
    assert.equal(cfg.backend, null);
    assert.equal(cfg.apiKey, null);
    assert.equal(cfg.configError, null);
  });

  it("uses OpenAI Whisper HTTPS endpoint when DISCORD_VOICE_STT_API_KEY is set", () => {
    const cfg = resolveVoiceSttConfig({
      DISCORD_VOICE_STT_API_KEY: "test-voice-key", // pragma: allowlist secret
    });
    assert.equal(cfg.backend, "http");
    assert.equal(cfg.url, DEFAULT_VOICE_STT_URL);
    assert.equal(cfg.model, DEFAULT_VOICE_STT_MODEL);
    assert.deepEqual(getVoiceSttPublicStatus(cfg), {
      voiceSttConfigured: true,
      voiceSttBackend: "http",
      voiceSttModel: DEFAULT_VOICE_STT_MODEL,
    });
  });

  it("resolves explicit DISCORD_VOICE_STT_PROVIDER=gemini with default gemini-2.5-flash model", () => {
    const cfg = resolveVoiceSttConfig({
      DISCORD_VOICE_STT_PROVIDER: "gemini",
      DISCORD_VOICE_STT_API_KEY: "test-gemini-key", // pragma: allowlist secret
    });
    assert.equal(cfg.backend, "gemini");
    assert.equal(cfg.model, DEFAULT_VOICE_STT_GEMINI_MODEL);
    assert.equal(
      cfg.url,
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
    );
    assert.deepEqual(getVoiceSttPublicStatus(cfg), {
      voiceSttConfigured: true,
      voiceSttBackend: "gemini",
      voiceSttModel: DEFAULT_VOICE_STT_GEMINI_MODEL,
    });
  });

  it("accepts google as an alias for gemini provider", () => {
    const cfg = resolveVoiceSttConfig({
      DISCORD_VOICE_STT_PROVIDER: "google",
      DISCORD_VOICE_STT_API_KEY: "test-gemini-key", // pragma: allowlist secret
      DISCORD_VOICE_STT_MODEL: "gemini-2.5-pro",
    });
    assert.equal(cfg.backend, "gemini");
    assert.equal(cfg.model, "gemini-2.5-pro");
  });

  it("infers gemini backend when DISCORD_VOICE_STT_MODEL starts with gemini without a custom URL", () => {
    const cfg = resolveVoiceSttConfig({
      DISCORD_VOICE_STT_MODEL: "gemini-2.5-flash",
      DISCORD_VOICE_STT_API_KEY: "test-gemini-key", // pragma: allowlist secret
    });
    assert.equal(cfg.backend, "gemini");
    assert.equal(cfg.model, "gemini-2.5-flash");
  });

  it("rejects unsupported DISCORD_VOICE_STT_PROVIDER values with a config error", () => {
    const cfg = resolveVoiceSttConfig({
      DISCORD_VOICE_STT_PROVIDER: "unknown-provider",
      DISCORD_VOICE_STT_API_KEY: "test-key", // pragma: allowlist secret
    });
    assert.equal(cfg.backend, null);
    assert.match(cfg.configError ?? "", /Unsupported DISCORD_VOICE_STT_PROVIDER/);
  });

  it("rejects Gemini configuration when DISCORD_VOICE_STT_API_KEY is missing", () => {
    const cfg = resolveVoiceSttConfig({
      DISCORD_VOICE_STT_PROVIDER: "gemini",
      GEMINI_API_KEY: "ambient-gemini-ignored", // pragma: allowlist secret
    });
    assert.equal(cfg.backend, null);
    assert.match(cfg.configError ?? "", /DISCORD_VOICE_STT_API_KEY/);
  });

  it("rejects Gemini model IDs containing path traversal or invalid characters", () => {
    for (const bad of ["../other", "gemini-2.5/../../evil", "gemini?key=1", "gemini 2.5"]) {
      assert.equal(validateGeminiModelId(bad).ok, false, `expected ${bad} to be rejected`);
      const cfg = resolveVoiceSttConfig({
        DISCORD_VOICE_STT_PROVIDER: "gemini",
        DISCORD_VOICE_STT_API_KEY: "test-gemini-key", // pragma: allowlist secret
        DISCORD_VOICE_STT_MODEL: bad,
      });
      assert.equal(cfg.backend, null);
      assert.ok(cfg.configError);
    }
  });

  it("omits voiceSttModel from public status for cli backend", () => {
    const cfg = resolveVoiceSttConfig({
      DISCORD_VOICE_STT_CMD: "whisper-cli -m /models/base.bin -f {file}",
    });
    assert.equal(cfg.backend, "cli");
    assert.deepEqual(cfg.cmd, ["whisper-cli", "-m", "/models/base.bin", "-f", "{file}"]);
    assert.deepEqual(getVoiceSttPublicStatus(cfg), {
      voiceSttConfigured: true,
      voiceSttBackend: "cli",
      voiceSttModel: null,
    });
  });

  it("does not forward ambient OPENAI_API_KEY to a custom DISCORD_VOICE_STT_URL host", () => {
    const cfg = resolveVoiceSttConfig({
      OPENAI_API_KEY: "test-openai-ambient", // pragma: allowlist secret
      DISCORD_VOICE_STT_URL: "https://third-party-stt.example.com/v1/audio/transcriptions",
    });
    assert.equal(cfg.backend, "http");
    assert.equal(cfg.url, "https://third-party-stt.example.com/v1/audio/transcriptions");
    assert.equal(cfg.apiKey, null);
  });

  it("allows loopback http:// endpoints for local Whisper servers", () => {
    const res = validateVoiceSttUrl("http://127.0.0.1:8080/v1/audio/transcriptions");
    assert.equal(res.ok, true);
  });

  it("rejects non-loopback cleartext http:// endpoints", () => {
    const res = validateVoiceSttUrl("http://whisper.example.com/v1/audio/transcriptions");
    assert.equal(res.ok, false);
  });

  it("blocks cloud metadata link-local hosts against SSRF", () => {
    const res = validateVoiceSttUrl("https://169.254.169.254/latest/meta-data/");
    assert.equal(res.ok, false);
  });

  it("rejects URLs with embedded credentials", () => {
    const res = validateVoiceSttUrl("https://user:secret@api.example.com/v1/audio/transcriptions");
    assert.equal(res.ok, false);
  });

  it("rejects CLI commands containing unquoted shell metacharacters", () => {
    const res = tokenizeVoiceSttCommand("whisper-cli {file}; rm -rf /");
    assert.equal(res.ok, false);
  });

  it("tokenizes quoted CLI arguments without a shell", () => {
    const res = tokenizeVoiceSttCommand(`whisper-cli --model "/path/with spaces/ggml.bin" -f '{file}'`);
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.deepEqual(res.argv, ["whisper-cli", "--model", "/path/with spaces/ggml.bin", "-f", "{file}"]);
  });
});

describe("voice STT transcription backends", () => {
  it("returns actionable setup hint when STT is unconfigured", async () => {
    const result = await transcribeVoiceAudio(
      { audio: Buffer.from("ogg-bytes"), filename: "voice.ogg", contentType: "audio/ogg" },
      { config: resolveVoiceSttConfig({}) },
    );
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "unconfigured");
    assert.equal(result.error, VOICE_STT_UNCONFIGURED_HINT);
  });

  it("sends Gemini API key in x-goog-api-key header without putting it in the URL", async () => {
    let capturedUrl = "";
    let capturedHeader = "";
    let capturedRedirect: RequestRedirect | undefined;
    const key = "dummy-gemini-key-hdr"; // pragma: allowlist secret

    const fakeFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedHeader = (init?.headers as Record<string, string>)?.["x-goog-api-key"] ?? "";
      capturedRedirect = init?.redirect;
      return new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: "hello from gemini" }] } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const config = resolveVoiceSttConfig({
      DISCORD_VOICE_STT_PROVIDER: "gemini",
      DISCORD_VOICE_STT_API_KEY: key,
      DISCORD_VOICE_STT_MODEL: "gemini-2.5-flash",
    });

    const result = await transcribeVoiceAudio(
      { audio: Buffer.from("ogg-bytes"), filename: "voice-message.ogg", contentType: "audio/ogg; codecs=opus" },
      { config, fetchImpl: fakeFetch },
    );

    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.backend, "gemini");
    assert.equal(capturedUrl, "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent");
    assert.ok(!capturedUrl.includes(key));
    assert.equal(capturedHeader, key);
    assert.equal(capturedRedirect, "error");
  });

  it("extracts non-thought transcript text from Gemini inlineData response", async () => {
    let parsedBody: any = null;
    const rawAudio = Buffer.from("opus-audio-sample");

    const fakeFetch: typeof fetch = async (_input, init) => {
      parsedBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  { text: "internal reasoning", thought: true },
                  { text: "check status of PR 1837" },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const config = resolveVoiceSttConfig({
      DISCORD_VOICE_STT_PROVIDER: "gemini",
      DISCORD_VOICE_STT_API_KEY: "dummy-gemini-key", // pragma: allowlist secret
    });

    const result = await transcribeVoiceAudio(
      { audio: rawAudio, filename: "voice-message.ogg", contentType: "audio/ogg; codecs=opus" },
      { config, fetchImpl: fakeFetch },
    );

    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.transcript, "check status of PR 1837");
    const parts = parsedBody?.contents?.[0]?.parts;
    assert.equal(parts?.[1]?.inlineData?.mimeType, "audio/ogg");
    assert.equal(parts?.[1]?.inlineData?.data, rawAudio.toString("base64"));
  });

  it("sends multipart FormData with Bearer authorization to HTTP Whisper", async () => {
    let capturedUrl = "";
    let capturedAuth = "";
    let capturedModel = "";
    let capturedFileName = "";

    const fakeFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedAuth = (init?.headers as Record<string, string>)?.Authorization ?? "";
      const body = init?.body as FormData;
      capturedModel = String(body.get("model"));
      const uploaded = body.get("file") as File;
      capturedFileName = uploaded.name;
      return new Response(JSON.stringify({ text: "  deploy the build  " }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const token = "dummy-stt-key-123"; // pragma: allowlist secret
    const config = resolveVoiceSttConfig({
      DISCORD_VOICE_STT_URL: "https://stt.example.com/v1/audio/transcriptions",
      DISCORD_VOICE_STT_API_KEY: token,
      DISCORD_VOICE_STT_MODEL: "whisper-large-v3",
    });

    const result = await transcribeVoiceAudio(
      { audio: Buffer.from("fake-opus-audio"), filename: "voice-message.ogg", contentType: "audio/ogg" },
      { config, fetchImpl: fakeFetch },
    );

    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.backend, "http");
    assert.equal(result.transcript, "deploy the build");
    assert.equal(capturedUrl, "https://stt.example.com/v1/audio/transcriptions");
    assert.equal(capturedAuth, `Bearer ${token}`);
    assert.equal(capturedModel, "whisper-large-v3");
    assert.equal(capturedFileName, "voice-message.ogg");
  });

  it("sets redirect to error on HTTP Whisper requests to block redirect SSRF", async () => {
    let capturedRedirect: RequestRedirect | undefined;
    const fakeFetch: typeof fetch = async (_input, init) => {
      capturedRedirect = init?.redirect;
      return new Response(JSON.stringify({ text: "ok" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const config = resolveVoiceSttConfig({ DISCORD_VOICE_STT_API_KEY: "test-key" }); // pragma: allowlist secret
    await transcribeVoiceAudio(
      { audio: Buffer.from("opus"), filename: "voice.ogg" },
      { config, fetchImpl: fakeFetch },
    );
    assert.equal(capturedRedirect, "error");
  });

  it("parses plain-text HTTP transcription responses", async () => {
    const fakeFetch: typeof fetch = async () =>
      new Response("check failing tests\n", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    const config = resolveVoiceSttConfig({ DISCORD_VOICE_STT_URL: "http://127.0.0.1:9000/transcribe" });
    const result = await transcribeVoiceAudio(
      { audio: Buffer.from("ogg"), filename: "note.ogg" },
      { config, fetchImpl: fakeFetch },
    );
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.transcript, "check failing tests");
  });

  it("cancels streaming HTTP response before buffering past MAX_VOICE_STT_RESPONSE_BYTES", async () => {
    let chunksPulled = 0;
    let streamCancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        controller.enqueue(new Uint8Array(64 * 1024).fill(65));
      },
      cancel() {
        streamCancelled = true;
      },
    });
    const fakeFetch: typeof fetch = async () =>
      new Response(stream, { status: 200, headers: { "content-type": "text/plain" } });
    const config = resolveVoiceSttConfig({ DISCORD_VOICE_STT_URL: "http://127.0.0.1:9000/transcribe" });
    const result = await transcribeVoiceAudio(
      { audio: Buffer.from("ogg"), filename: "note.ogg" },
      { config, fetchImpl: fakeFetch },
    );
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "http-error");
    assert.equal(streamCancelled, true);
    assert.ok(chunksPulled <= 6, `expected early abort, pulled ${chunksPulled} chunks`);
  });

  it("returns http-error on non-2xx status without leaking the API key", async () => {
    const dummyKey = "never-leak-voice-key"; // pragma: allowlist secret
    const fakeFetch: typeof fetch = async () =>
      new Response(`Unauthorized for ${dummyKey}`, { status: 401 });
    const config = resolveVoiceSttConfig({ DISCORD_VOICE_STT_API_KEY: dummyKey });
    const result = await transcribeVoiceAudio(
      { audio: Buffer.from("ogg"), filename: "note.ogg" },
      { config, fetchImpl: fakeFetch },
    );
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "http-error");
    assert.ok(!result.error.includes(dummyKey));
  });

  it("runs local CLI via execFile substituting {file} with the temp audio path", async () => {
    const tempDir = makeTempDir("discord-voice-cli-");
    let seenFile = "";
    let seenPath = "";
    let sawPayload = false;

    const config = resolveVoiceSttConfig({
      DISCORD_VOICE_STT_CMD: "whisper-cli -m /models/base.bin -f {file} --no-timestamps",
    });
    const result = await transcribeVoiceAudio(
      { audio: Buffer.from("audio-payload"), filename: "voice-message.ogg", contentType: "audio/ogg" },
      {
        config,
        tempDir,
        execFileImpl: async (file, args) => {
          seenFile = file;
          seenPath = args[3]!;
          sawPayload = fs.existsSync(seenPath) && fs.readFileSync(seenPath, "utf-8") === "audio-payload";
          return { stdout: "  run unit tests\n", stderr: "" };
        },
      },
    );

    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.backend, "cli");
    assert.equal(result.transcript, "run unit tests");
    assert.equal(seenFile, "whisper-cli");
    assert.equal(sawPayload, true);
    assert.ok(seenPath.startsWith(path.resolve(tempDir)));
  });

  it("removes the temporary audio file after local CLI transcription succeeds", async () => {
    const tempDir = makeTempDir("discord-voice-cli-clean-");
    const config = resolveVoiceSttConfig({
      DISCORD_VOICE_STT_CMD: "whisper-cli -f {file}",
    });
    await transcribeVoiceAudio(
      { audio: Buffer.from("audio-payload"), filename: "voice-message.ogg", contentType: "audio/ogg" },
      {
        config,
        tempDir,
        execFileImpl: async () => ({ stdout: "done", stderr: "" }),
      },
    );
    assert.equal(fs.readdirSync(tempDir).length, 0);
  });

  it("cleans up the temp audio file when local CLI execution fails", async () => {
    const tempDir = makeTempDir("discord-voice-cli-err-");
    let appendedPath = "";

    const config = resolveVoiceSttConfig({
      DISCORD_VOICE_STT_CMD: "whisper-cli --model tiny",
    });
    const result = await transcribeVoiceAudio(
      { audio: Buffer.from("audio-payload"), filename: "voice.ogg" },
      {
        config,
        tempDir,
        execFileImpl: async (_file, args) => {
          appendedPath = args[args.length - 1]!;
          assert.equal(fs.existsSync(appendedPath), true);
          throw new Error("spawn whisper-cli ENOENT");
        },
      },
    );

    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "cli-error");
    assert.equal(fs.existsSync(appendedPath), false);
    assert.equal(fs.readdirSync(tempDir).length, 0);
  });

  it("rejects audio buffers larger than MAX_AUDIO_BYTES", async () => {
    const oversized = Buffer.alloc(MAX_AUDIO_BYTES + 1);
    const config = resolveVoiceSttConfig({ DISCORD_VOICE_STT_API_KEY: "test-key" }); // pragma: allowlist secret
    const result = await transcribeVoiceAudio(
      { audio: oversized, filename: "huge.ogg" },
      { config },
    );
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "too-large");
  });
});

describe("voice transcript echo formatting", () => {
  it("formats transcript echo as 🎙️ *\"<transcript>\"*", () => {
    assert.equal(formatVoiceTranscriptEcho("fix the login bug"), '🎙️ *"fix the login bug"*');
  });

  it("escapes asterisks so italic wrapping stays balanced", () => {
    assert.equal(formatVoiceTranscriptEcho("2 * 3 = 6"), '🎙️ *"2 \\* 3 = 6"*');
  });

  it("keeps asterisk-heavy transcript echo within Discord's 2000-character limit", () => {
    const chunks = formatVoiceTranscriptEchoChunks("*".repeat(1900));
    assert.ok(chunks.length >= 2);
    for (const chunk of chunks) {
      assert.ok(chunk.length <= 2000, `expected <= 2000 chars, got ${chunk.length}`);
      assert.ok(chunk.startsWith('🎙️ *"'));
      assert.ok(chunk.endsWith('"*'));
    }
    const echoedAsterisks = chunks.join("").match(/\\\*/g)?.length ?? 0;
    assert.equal(echoedAsterisks, 1900);
  });

  it("splits long dictations across multiple echo chunks without dropping trailing text", () => {
    const longTranscript = `${"segment ".repeat(400)}FINAL_TAIL_MARKER`;
    const chunks = formatVoiceTranscriptEchoChunks(longTranscript);
    assert.ok(chunks.length >= 2);
    for (const chunk of chunks) {
      assert.ok(chunk.length <= 2000, `expected <= 2000 chars, got ${chunk.length}`);
    }
    assert.ok(chunks[chunks.length - 1]!.includes("FINAL_TAIL_MARKER"));
  });
});
