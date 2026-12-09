import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { SessionStore } from "../../src/sessions.js";
import { InMemoryProviderRuntime } from "./helpers/in-memory-runtime.js";

describe("message boundary separator", () => {
  /**
   * Simulate the concatenation + post-processing logic from sessions.ts prompt().
   * Records boundary positions during streaming, then inserts \n\n only for non-JSON.
   */
  function concatenateDeltas(events: Array<{ message: object; delta: string }>): string {
    let responseText = "";
    let lastAssistantMessage: object | null = null;
    const messageBoundaries: number[] = [];
    // In tests, we use object identity to signal new messages (same as message_start in prod).
    // Each distinct object = a new logical assistant message.

    for (const event of events) {
      if (lastAssistantMessage !== null && event.message !== lastAssistantMessage && responseText.length > 0) {
        const lastBoundary = messageBoundaries.length > 0 ? messageBoundaries[messageBoundaries.length - 1] : -1;
        if (responseText.length !== lastBoundary) {
          messageBoundaries.push(responseText.length);
        }
      }
      lastAssistantMessage = event.message;
      responseText += event.delta;
    }

    // Post-process: insert \n\n only for non-JSON responses
    if (messageBoundaries.length > 0 && responseText.length > 0) {
      const trimmed = responseText.trim();
      const looksLikeJson = (trimmed.charCodeAt(0) === 123 && trimmed.charCodeAt(trimmed.length - 1) === 125) ||
                            (trimmed.charCodeAt(0) === 91 && trimmed.charCodeAt(trimmed.length - 1) === 93);
      let isJson = false;
      if (looksLikeJson) {
        try {
          JSON.parse(responseText);
          isJson = true;
        } catch {
          // Not valid JSON
        }
      }
      if (!isJson) {
        // Find JSON regions (forward scan, skip strings)
        const jsonRegions: Array<[number, number]> = [];
        let inStr2 = false, esc2 = false;
        for (let si = 0; si < responseText.length; si++) {
          const c = responseText.charCodeAt(si);
          if (esc2) { esc2 = false; continue; }
          if (c === 92) { esc2 = true; continue; }
          if (c === 34) { inStr2 = !inStr2; continue; }
          if (inStr2) continue;
          if (c === 123 || c === 91) {
            const close = c === 123 ? 125 : 93;
            let depth = 1, s2 = false, e2 = false;
            let ei = si + 1;
            for (; ei < responseText.length && depth > 0; ei++) {
              const ch = responseText.charCodeAt(ei);
              if (e2) { e2 = false; continue; }
              if (ch === 92) { e2 = true; continue; }
              if (ch === 34) { s2 = !s2; continue; }
              if (s2) continue;
              if (ch === c) depth++;
              else if (ch === close) depth--;
            }
            if (depth === 0) {
              const hasB = messageBoundaries.some(b => b > si && b < ei);
              if (hasB) {
                try {
                  JSON.parse(responseText.slice(si, ei));
                  jsonRegions.push([si, ei]);
                  si = ei - 1;
                } catch {
                  // Not valid JSON — don't skip, inner regions may be valid
                }
              } else {
                si = ei - 1;
              }
            }
          }
        }

        const parts: string[] = [];
        let prev = 0;
        for (const pos of messageBoundaries) {
          const inside = jsonRegions.some(([s, e]) => pos > s && pos < e);
          if (!inside) {
            parts.push(responseText.slice(prev, pos));
            prev = pos;
          }
        }
        parts.push(responseText.slice(prev));
        responseText = parts.join("\n\n");
      }
    }
    return responseText;
  }

  /** Build events where each message contributes one delta chunk. */
  function stream(chunks: string[]): Array<{ message: object; delta: string }> {
    return chunks.map((delta) => ({ message: {}, delta }));
  }

  it("prose messages get \\n\\n separators (single message and reused message ref do not)", () => {
    const msg = {};
    assert.equal(
      concatenateDeltas([
        { message: msg, delta: "Hello " },
        { message: msg, delta: "world" },
      ]),
      "Hello world",
    );
    assert.equal(
      concatenateDeltas([
        { message: msg, delta: "chunk1 " },
        { message: msg, delta: "chunk2 " },
        { message: msg, delta: "chunk3" },
      ]),
      "chunk1 chunk2 chunk3",
    );
    const cases: Array<{ name: string; chunks: string[]; expected: string }> = [
      { name: "two messages", chunks: ["First part.", "Second part."], expected: "First part.\n\nSecond part." },
      { name: "three messages", chunks: ["A.", "B.", "C."], expected: "A.\n\nB.\n\nC." },
      {
        name: "five messages",
        chunks: ["One.", "Two.", "Three.", "Four.", "Five."],
        expected: "One.\n\nTwo.\n\nThree.\n\nFour.\n\nFive.",
      },
    ];
    for (const { name, chunks, expected } of cases) {
      assert.equal(concatenateDeltas(stream(chunks)), expected, name);
    }
  });

  it("non-JSON text with braces/brackets still gets separators", () => {
    const cases: Array<{ name: string; chunks: string[]; expected: string }> = [
      { name: "braces in middle", chunks: ["Here is a result.", "It has {braces} in it."], expected: "Here is a result.\n\nIt has {braces} in it." },
      { name: "malformed JSON braces", chunks: ["{invalid", " json}"], expected: "{invalid\n\n json}" },
      { name: "leading [ but not JSON", chunks: ["[INFO] Starting process.", "Process complete."], expected: "[INFO] Starting process.\n\nProcess complete." },
      {
        name: "markdown JSON fence (not bare JSON)",
        chunks: ['```json\n{"key": "value"}\n```', "Here is the explanation."],
        expected: '```json\n{"key": "value"}\n```\n\nHere is the explanation.',
      },
      { name: "square brackets, not JSON array", chunks: ["[note: this is", " not json]"], expected: "[note: this is\n\n not json]" },
    ];
    for (const { name, chunks, expected } of cases) {
      assert.equal(concatenateDeltas(stream(chunks)), expected, name);
    }
  });

  it("pure JSON responses pass through unchanged (no separators)", () => {
    const cases: Array<{ name: string; chunks: string[]; expected: string }> = [
      { name: "JSON object", chunks: ['{"project_', 'name": "test"}'], expected: '{"project_name": "test"}' },
      { name: "JSON array", chunks: ['[{"id":', ' 1}]'], expected: '[{"id": 1}]' },
      { name: "leading/trailing whitespace", chunks: ['  {"key":', ' "value"}  '], expected: '  {"key": "value"}  ' },
      { name: "nested object", chunks: ['{"nav": [{"group":', ' "Overview", "pages":', ' []}]}'], expected: '{"nav": [{"group": "Overview", "pages": []}]}' },
      { name: "empty object", chunks: ["{", "}"], expected: "{}" },
      { name: "array of strings", chunks: ['["hello",', ' "world"]'], expected: '["hello", "world"]' },
      { name: "newlines inside", chunks: ['{\n  "key":', ' "value"\n}'], expected: '{\n  "key": "value"\n}' },
      { name: "single-message JSON", chunks: ['{"name": "test", "version": "1.0.0"}'], expected: '{"name": "test", "version": "1.0.0"}' },
    ];
    for (const { name, chunks, expected } of cases) {
      const result = concatenateDeltas(stream(chunks));
      assert.equal(result, expected, name);
      assert.doesNotThrow(() => JSON.parse(result), `${name}: must be valid JSON`);
    }
    // Degenerate streams: empty input and a lone message pass through untouched.
    assert.equal(concatenateDeltas([]), "");
    assert.equal(concatenateDeltas(stream(["Only message"])), "Only message");
  });

  it("boundaries inside JSON (mid-key, mid-value, after prose) must not corrupt it", () => {
    // Pure JSON split mid-key: {"project_ | name": ...}
    let result = concatenateDeltas(stream(['{"project_', 'name": "test"}']));
    assert.doesNotThrow(() => JSON.parse(result), "mid-key boundary: JSON must remain valid");
    assert.ok(!result.includes("\n\n"), "no \\n\\n should be inside JSON");

    // Pure JSON split mid-value: "do | cite"
    result = concatenateDeltas(stream(['{"name": "do', 'csite"}']));
    assert.equal(JSON.parse(result).name, "docsite", "mid-value boundary must not split the string");

    // Prose preamble then JSON: whole response is not valid JSON, so only
    // the prose boundary may receive a separator.
    result = concatenateDeltas(stream(["I'll explore the repo.", 'Here is the plan: ', '{"project_name": "acme-docs", "pages": ["overview"]}']));
    const jsonMatch = result.match(/\{.*\}/s);
    assert.ok(jsonMatch, "should contain a JSON object");
    assert.doesNotThrow(() => JSON.parse(jsonMatch![0]), "JSON after prose must be valid");

    // Real streaming bug: prose, then JSON split mid-key across messages.
    result = concatenateDeltas(stream(["Here is the plan: ", '{"project_', 'name": "acme-docs", "pages": ["overview"]}']));
    const bugMatch = result.match(/\{.*\}/s);
    assert.ok(bugMatch, "should contain JSON");
    assert.doesNotThrow(() => JSON.parse(bugMatch![0]), `JSON must be valid, got: ${bugMatch![0]}`);

    // Docsite scenario: multi-tool prose then a JSON documentation plan.
    result = concatenateDeltas(stream([
      "Let me analyze the codebase.",
      "I've read the main files.",
      "Here is the documentation plan:\n",
      '{"project_name": "pi-sidecar", "navigation": [{"group": "Overview", "pages": [{"slug": "intro"}]}]}',
    ]));
    const plan = result.match(/\{.*\}/s);
    assert.ok(plan, "should contain JSON");
    assert.equal(JSON.parse(plan![0]).project_name, "pi-sidecar");
  });

  it("SessionStore.prompt handles pathological unclosed braces in linear time and protects inner JSON (#1256)", async () => {
    const unclosedPrefix = "{ ".repeat(4000);
    const trailingTail = "x".repeat(4000);
    let listener: ((event: any) => void) | undefined;
    const store = new SessionStore({
      runtime: new InMemoryProviderRuntime({
        ready: true,
        allowAnyModel: true,
        sessionFactory: () => ({
          subscribe(cb) {
            listener = cb;
            return () => { listener = undefined; };
          },
          async prompt() {
            listener?.({ type: "message_start", message: { role: "assistant" } });
            listener?.({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: `${unclosedPrefix}{"key":` } });
            listener?.({ type: "message_start", message: { role: "assistant" } });
            listener?.({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: ` "val"} tail ` } });
            listener?.({ type: "message_start", message: { role: "assistant" } });
            listener?.({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: `after ${trailingTail}` } });
            listener?.({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "done" }] }] });
          },
          async abort() {},
          dispose() {},
        }),
      }),
    });
    const sessionId = await store.create({
      provider: "test",
      model: "test",
      systemPrompt: "test",
      cwd: "/tmp",
    });

    const start = Date.now();
    const res = await store.prompt(sessionId, "go");
    const elapsed = Date.now() - start;

    assert.ok(elapsed < 500, `expected linear-time boundary scan (<500ms), took ${elapsed}ms`);
    assert.ok(res.text.includes('{"key": "val"}'), "inner JSON spanning boundary must remain intact");
    assert.ok(res.text.includes('tail \n\nafter '), "prose boundary outside JSON must receive separator");
    await store.disposeAll();
  });
});
