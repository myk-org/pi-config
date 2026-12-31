import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import type { IncomingMessage } from "node:http";
import { parseBody } from "../../src/index.js";
import { readBoundedResponseBytes, ResponseTooLargeError, sanitizeUrlForLog } from "../../src/http-helpers.js";

/** Create a mock IncomingMessage from a PassThrough stream */
function createMockRequest(): PassThrough {
  return new PassThrough();
}

describe("parseBody", () => {
  it("rejects body exceeding 1MB limit", async () => {
    const stream = createMockRequest();
    const promise = parseBody(stream as unknown as IncomingMessage);

    // Write a payload larger than MAX_BODY_SIZE (1MB)
    const chunk = "x".repeat(64 * 1024); // 64KB chunks
    for (let i = 0; i < 20; i++) {
      stream.write(chunk);
    }
    // Total: 1.25MB > 1MB

    await assert.rejects(promise, { message: "Payload too large" });

    // End the stream to clean up
    stream.end();
  });

  it("handles split multi-byte UTF-8 characters across TCP chunks (#1256)", async () => {
    const stream = createMockRequest();
    const promise = parseBody(stream as unknown as IncomingMessage);

    // 4-byte UTF-8 emoji split mid-codepoint across two chunks
    const raw = Buffer.from(JSON.stringify({ msg: "hello 🚀 world" }), "utf8");
    const emojiStart = raw.indexOf(Buffer.from("🚀", "utf8"));
    stream.write(raw.subarray(0, emojiStart + 2));
    stream.write(raw.subarray(emojiStart + 2));
    stream.end();

    const result = await promise;
    assert.deepEqual(result, { msg: "hello 🚀 world" });
  });
});

describe("http-helpers shared utilities (#1254)", () => {
  it("sanitizeUrlForLog defaults to origin-only and supports includePath", () => {
    const url = "https://user:pass@example.com:8443/secret/path?api_key=123#frag"; // pragma: allowlist secret — synthetic test URL
    assert.equal(sanitizeUrlForLog(url), "https://example.com:8443");
    assert.equal(sanitizeUrlForLog(url, { includePath: true }), "https://example.com:8443/secret/path");
    assert.equal(sanitizeUrlForLog(undefined), "(unparseable)");
    assert.equal(sanitizeUrlForLog("not-a-url", { fallback: "[invalid-url]" }), "[invalid-url]");
  });

  it("readBoundedResponseBytes handles exact fit, truncate mode, and throw mode", async () => {
    const okResp = new Response("hello world");
    const ok = await readBoundedResponseBytes(okResp, 11);
    assert.equal(ok.hasBody, true);
    assert.equal(ok.truncated, false);
    assert.equal(new TextDecoder().decode(ok.bytes), "hello world");

    const truncResp = new Response("0123456789");
    const trunc = await readBoundedResponseBytes(truncResp, 4, { truncate: true });
    assert.equal(trunc.truncated, true);
    assert.equal(new TextDecoder().decode(trunc.bytes), "0123");

    const overflowResp = new Response("0123456789");
    await assert.rejects(
      readBoundedResponseBytes(overflowResp, 4),
      ResponseTooLargeError,
    );
  });
});
