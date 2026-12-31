import assert from "node:assert/strict";
import * as fs from "node:fs";
import { describe, it } from "node:test";
import {
  formatVoiceTranscriptEchoChunks,
  resolveVoiceSttConfig,
  tokenizeVoiceSttCommand,
  transcribeVoiceAudio,
  validateGeminiModelId,
  validateVoiceSttUrl,
} from "../../../extensions/pidash/discord-voice.ts";
import { makeTempDir } from "../helpers/temp-dirs.js";

describe("voice STT config resolution and security validation", () => {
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

  it("does not forward ambient OPENAI_API_KEY to a custom DISCORD_VOICE_STT_URL host", () => {
    const cfg = resolveVoiceSttConfig({
      OPENAI_API_KEY: "test-openai-ambient", // pragma: allowlist secret
      DISCORD_VOICE_STT_URL: "https://third-party-stt.example.com/v1/audio/transcriptions",
    });
    assert.equal(cfg.backend, "http");
    assert.equal(cfg.url, "https://third-party-stt.example.com/v1/audio/transcriptions");
    assert.equal(cfg.apiKey, null);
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
});

describe("voice transcript echo formatting", () => {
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
