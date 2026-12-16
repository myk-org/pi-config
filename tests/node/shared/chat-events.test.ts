import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extractToolResultOutput,
  initialRenderState,
  MAX_PENDING_THINKING_CHARS,
  renderEvent,
  renderEvents,
  toolLine,
} from "../../../extensions/shared/chat/chat-events.ts";
import { redactChatSecrets } from "../../../extensions/shared/chat/chat-redact.ts";

describe("chat-events tool_execution_end handling", () => {
  it("emits a structured tool-result action from tool_execution_end content blocks", () => {
    const state = initialRenderState();
    const action = renderEvent(
      {
        type: "tool_execution_end",
        toolCallId: "tc-1",
        toolName: "bash",
        isError: false,
        result: {
          content: [{ type: "text", text: "all tests passed" }],
        },
      },
      state,
    );

    assert.deepEqual(action, {
      kind: "tool-result",
      toolCallId: "tc-1",
      toolName: "bash",
      output: "all tests passed",
      isError: false,
    });
  });

  it("preserves isError true on failing tool_execution_end events", () => {
    const state = initialRenderState();
    const action = renderEvent(
      {
        type: "tool_execution_end",
        toolCallId: "tc-err",
        toolName: "bash",
        isError: true,
        result: {
          content: [{ type: "text", text: "Command exited with code 1" }],
        },
      },
      state,
    );

    assert.equal(action.kind, "tool-result");
    if (action.kind === "tool-result") {
      assert.equal(action.isError, true);
      assert.equal(action.toolName, "bash");
      assert.equal(action.output, "Command exited with code 1");
    }
  });

  it("extracts multi-part text with image markers from tool_execution_end", () => {
    const output = extractToolResultOutput({
      type: "tool_execution_end",
      toolName: "read",
      result: {
        content: [
          { type: "text", text: "line one" },
          { type: "image", mimeType: "image/png" },
          { type: "text", text: "line two" },
        ],
      },
    });

    assert.equal(output, "line one\n[image: image/png]\nline two");
  });

  it("appends fullOutputError notice from tool_execution_end details", () => {
    const output = extractToolResultOutput({
      type: "tool_execution_end",
      toolName: "bash",
      result: {
        content: [{ type: "text", text: "partial stdout" }],
        details: { fullOutputError: "ENOSPC: no space left on device" },
      },
    });

    assert.equal(output, "partial stdout\n⚠️ Full output not saved: ENOSPC: no space left on device");
  });

  it("extracts string tool result payloads directly", () => {
    const output = extractToolResultOutput({
      type: "tool_execution_end",
      toolName: "bash",
      result: "ok",
    });

    assert.equal(output, "ok");
  });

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
  it("accumulates thinking_delta chunks until thinking_end flushes them", () => {
    const state = initialRenderState();
    assert.deepEqual(
      renderEvents({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "First " } }, state),
      [],
    );
    assert.deepEqual(
      renderEvents({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "thought." } }, state),
      [],
    );

    const flushed = renderEvents(
      { type: "message_update", assistantMessageEvent: { type: "thinking_end" } },
      state,
    );
    assert.deepEqual(flushed, [{ kind: "thinking", text: "First thought." }]);
    assert.equal(state.pendingThinking, "");
  });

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

  it("flushes pending thinking alongside assistant text on message_end", () => {
    const state = initialRenderState();
    renderEvents({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "Checking math" } }, state);
    // Simulate provider jumping straight to message_end without thinking_end.
    state.pendingText = "The answer is 42.";

    const actions = renderEvents({ type: "message_end", message: { role: "assistant" } }, state);
    assert.deepEqual(actions, [
      { kind: "thinking", text: "Checking math" },
      { kind: "flush-assistant", text: "The answer is 42." },
    ]);
  });

  it("flushes pending thinking before agent-end on agent_end", () => {
    const state = initialRenderState();
    renderEvents({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "Final check" } }, state);

    const actions = renderEvents({ type: "agent_end" }, state);
    assert.deepEqual(actions, [
      { kind: "thinking", text: "Final check" },
      { kind: "agent-end" },
    ]);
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

  it("ignores whitespace-only thinking blocks on flush", () => {
    const state = initialRenderState();
    renderEvents({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "   \n\t  " } }, state);
    assert.deepEqual(
      renderEvents({ type: "message_update", assistantMessageEvent: { type: "thinking_end" } }, state),
      [],
    );
  });

  it("caps buffered thinking_delta accumulation at MAX_PENDING_THINKING_CHARS", () => {
    const state = initialRenderState();
    renderEvents(
      { type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "a".repeat(MAX_PENDING_THINKING_CHARS + 500) } },
      state,
    );
    assert.equal(state.pendingThinking?.length, MAX_PENDING_THINKING_CHARS);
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

  it("preserves ignored non-secret environment variables", () => {
    const output = redactChatSecrets("Author is Developer Name", {
      env: { GIT_AUTHOR_NAME: "Developer Name" },
    });

    assert.equal(output, "Author is Developer Name");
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

  it("redacts unquoted YAML secret fields", () => {
    const val = "yaml".concat("val123456"); // pragma: allowlist secret
    const output = redactChatSecrets(`api_key: ${val}\nhost: localhost`, { env: {} });

    assert.equal(output.includes(val), false);
    assert.match(output, /api_key: \[REDACTED\]/);
    assert.match(output, /host: localhost/);
  });

  it("redacts quoted YAML secret fields", () => {
    const valA = "yaml".concat("client123456"); // pragma: allowlist secret
    const valB = "yaml".concat("pass987654"); // pragma: allowlist secret
    const output = redactChatSecrets(`client_secret: "${valA}"\n  db_password: '${valB}'`, { env: {} });

    assert.equal(output.includes(valA), false);
    assert.equal(output.includes(valB), false);
    assert.match(output, /client_secret: "\[REDACTED\]"/);
    assert.match(output, /db_password: '\[REDACTED\]'/);
  });

  it("redacts quoted Cookie headers", () => {
    const cookieVal = "session=".concat("COOKIEVAL123456"); // pragma: allowlist secret
    const output = redactChatSecrets(`Cookie: "${cookieVal}"`, { env: {} });

    assert.equal(output.includes("COOKIEVAL123456"), false);
    assert.match(output, /Cookie: "\[REDACTED:COOKIE\]"/);
  });

  it("redacts quoted Authorization headers", () => {
    const b64 = "dXNlcjpw".concat("YXNzd29yZA=="); // pragma: allowlist secret
    const output = redactChatSecrets(`Authorization: "Basic ${b64}"`, { env: {} });

    assert.equal(output.includes(b64), false);
    assert.match(output, /Authorization: "Basic \[REDACTED:AUTH\]"/);
  });

  it("redacts quoted Cookie headers containing escaped quotes", () => {
    const tail = "TAILVAL".concat("987654"); // pragma: allowlist secret
    const output = redactChatSecrets(`Cookie: "session=abc\\"${tail}"`, { env: {} });

    assert.equal(output.includes(tail), false);
    assert.match(output, /Cookie: "\[REDACTED:COOKIE\]"/);
  });

  it("redacts quoted Authorization headers containing escaped quotes", () => {
    const tail = "AUTHTAIL".concat("987654"); // pragma: allowlist secret
    const output = redactChatSecrets(`Authorization: "Basic prefix\\"${tail}"`, { env: {} });

    assert.equal(output.includes(tail), false);
    assert.match(output, /Authorization: "Basic \[REDACTED:AUTH\]"/);
  });

  it("redacts multiline single-quoted YAML secret scalars", () => {
    const partA = "yamlml".concat("val123456"); // pragma: allowlist secret
    const partB = "cont".concat("tail987654"); // pragma: allowlist secret
    const output = redactChatSecrets(`api_key: '${partA}\n  ${partB}'\nhost: localhost`, { env: {} });

    assert.equal(output.includes(partA), false);
    assert.equal(output.includes(partB), false);
    assert.match(output, /api_key: '\[REDACTED\]'/);
    assert.match(output, /host: localhost/);
  });

  it("redacts YAML block-scalar secret fields", () => {
    const line1 = "block".concat("secretline1"); // pragma: allowlist secret
    const line2 = "block".concat("secretline2"); // pragma: allowlist secret
    const output = redactChatSecrets(`api_key: |\n  ${line1}\n  ${line2}\nhost: localhost`, { env: {} });

    assert.equal(output.includes(line1), false);
    assert.equal(output.includes(line2), false);
    assert.match(output, /api_key: \[REDACTED\]/);
    assert.match(output, /host: localhost/);
  });

  it("redacts YAML block-scalar secret fields containing blank lines", () => {
    const line1 = "first".concat("secret12345"); // pragma: allowlist secret
    const line2 = "second".concat("secret67890"); // pragma: allowlist secret
    const output = redactChatSecrets(`api_key: |\n  ${line1}\n\n  ${line2}\nhost: localhost`, { env: {} });

    assert.equal(output.includes(line1), false);
    assert.equal(output.includes(line2), false);
    assert.match(output, /api_key: \[REDACTED\]\nhost: localhost/);
  });

  it("redacts multiline single-quoted YAML secrets containing blank lines", () => {
    const line1 = "quoted".concat("first12345"); // pragma: allowlist secret
    const line2 = "quoted".concat("second67890"); // pragma: allowlist secret
    const output = redactChatSecrets(`api_key: '${line1}\n\n  ${line2}'\nhost: localhost`, { env: {} });

    assert.equal(output.includes(line1), false);
    assert.equal(output.includes(line2), false);
    assert.match(output, /api_key: '\[REDACTED\]'\nhost: localhost/);
  });
});
