import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extractToolResultOutput,
  initialRenderState,
  renderEvent,
  renderEvents,
  toolLine,
} from "../../../extensions/shared/chat/chat-events.ts";
import { redactChatSecrets } from "../../../extensions/shared/chat/chat-redact.ts";

describe("chat-events tool_execution_end handling", () => {
  it("redacts built-in credential tokens from tool_execution_end output", () => {
    const fakeGh = `ghp_${"A".repeat(40)}`;
    const fakeAnthropic = `sk-ant-api03-${"B".repeat(30)}`;
    const output = extractToolResultOutput({
      type: "tool_execution_end",
      toolName: "bash",
      result: {
        content: [{ type: "text", text: `GH=${fakeGh}\nANT=${fakeAnthropic}` }],
      },
    });

    assert.doesNotMatch(output, /ghp_A+/);
    assert.doesNotMatch(output, /sk-ant-api03-B+/);
    assert.match(output, /\[REDACTED:GHTOKEN\]/);
    assert.match(output, /\[REDACTED:ANTHROPICKEY\]/);
  });

  it("redacts secrets in toolLine command previews", () => {
    const tokenPart = "supersecret".concat("bearertoken123456");
    const line = toolLine({
      toolName: "bash",
      args: { command: `curl -H "Authorization: Bearer ${tokenPart}" https://api.example.com` },
    });

    assert.ok(line);
    assert.equal(line.includes(tokenPart), false);
    assert.match(line, /\[REDACTED:BEARER\]/);
  });
});

describe("chat-events thinking_delta handling", () => {
  it("flushes pending thinking before the tool action on tool_execution_start", () => {
    const state = initialRenderState();
    renderEvents({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "Need to inspect tests" } }, state);

    const actions = renderEvents(
      { type: "tool_execution_start", toolCallId: "tc-think", toolName: "read", args: { path: "a.ts" } },
      state,
    );

    assert.equal(actions.length, 2);
    assert.deepEqual(actions[0], { kind: "thinking", text: "Need to inspect tests" });
    assert.equal(actions[1]?.kind, "tool");
  });

  it("redacts credentials from flushed thinking blocks", () => {
    const state = initialRenderState();
    const fakeKey = `AIza${"X".repeat(35)}`;
    renderEvents(
      { type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: `Found key ${fakeKey}` } },
      state,
    );

    const action = renderEvent({ type: "message_update", assistantMessageEvent: { type: "thinking_end" } }, state);
    assert.equal(action.kind, "thinking");
    if (action.kind === "thinking") {
      assert.doesNotMatch(action.text, /AIzaX+/);
      assert.match(action.text, /\[REDACTED:GOOGLEKEY\]/);
    }
  });
});

describe("chat-redact secret scrubbing", () => {
  it("redacts active secret environment variable values", () => {
    const fakeEnvSecret = ["fake", "env", "val", "987654"].join("-"); // pragma: allowlist secret
    const output = redactChatSecrets(`Leaked: ${fakeEnvSecret}`, {
      env: { DISCORD_BOT_TOKEN: fakeEnvSecret, GIT_AUTHOR_NAME: "Developer Name" },
    });

    assert.equal(output, "Leaked: [REDACTED:ENV]");
  });

  it("redacts camelCase JSON secret fields without altering benign keys", () => {
    const valA = "fixture".concat("val123456"); // pragma: allowlist secret
    const valB = "fixture".concat("val987654"); // pragma: allowlist secret
    const raw = JSON.stringify({
      apiKey: valA,
      clientSecret: valB,
      projectName: "pi-config-project",
    });
    const output = redactChatSecrets(raw, { env: {} });

    assert.equal(output.includes(valA), false);
    assert.equal(output.includes(valB), false);
    assert.match(output, /"projectName":"pi-config-project"/);
  });

  it("redacts env-style uppercase secret assignments", () => {
    const output = redactChatSecrets("export MY_SERVICE_TOKEN=abc123456789xyz\nPORT=8080", { env: {} });

    assert.doesNotMatch(output, /abc123456789xyz/);
    assert.match(output, /export MY_SERVICE_TOKEN=\[REDACTED\]/);
    assert.match(output, /PORT=8080/);
  });

  it("truncates safely when maxSpans redaction cap is exceeded", () => {
    const fakeToken = `ghp_${"Z".repeat(40)}`;
    const input = `${fakeToken} ${fakeToken} ${fakeToken}`;
    const output = redactChatSecrets(input, { env: {}, maxSpans: 1 });

    assert.doesNotMatch(output, /ghp_Z+/);
    assert.match(output, /\[REDACTED:TRUNCATED\]$/);
  });

  for (const [name, input, expected] of [
    ["an unquoted YAML field", "api_key: SECRETval1\nhost: localhost", "api_key: [REDACTED]\nhost: localhost"],
    ["quoted YAML fields", "client_secret: \"SECRETval1\"\n  db_password: 'SECRETval2'", "client_secret: \"[REDACTED]\"\n  db_password: '[REDACTED]'"], // pragma: allowlist secret
    ["a quoted YAML value with a blank line", "api_key: 'SECRETval1\n\n  SECRETval2'\nhost: localhost", "api_key: '[REDACTED]'\nhost: localhost"], // pragma: allowlist secret
    ["a YAML block with a blank line", "api_key: |\n  SECRETval1\n\n  SECRETval2\nhost: localhost", "api_key: [REDACTED]\nhost: localhost"],
    ["a cookie with an escaped quote", 'Cookie: "session=abc\\"SECRETval1"', 'Cookie: "[REDACTED:COOKIE]"'],
    ["an authorization header with an escaped quote", 'Authorization: "Basic prefix\\"SECRETval1"', 'Authorization: "Basic [REDACTED:AUTH]"'],
  ]) {
    it(`redacts ${name}`, () => assert.equal(redactChatSecrets(input, { env: {} }), expected)); // pragma: allowlist secret
  }
});
