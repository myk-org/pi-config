/**
 * Unit tests for bounded span-based text redaction (issue #1582).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  addRedactionSpan,
  advanceCodePoint,
  collectRegexMatches,
  DEFAULT_MAX_REDACTION_SPANS,
  DEFAULT_MAX_REGEX_MATCHES,
  renderRedactionSpans,
  type RedactionSpan,
} from "../../../extensions/shared/redaction-spans.js";
import { createSecretVault } from "../../../extensions/orchestrator/secret-obfuscation.js";
import type { Logger } from "../../../extensions/shared/logger.js";

function createFakeLogger(): { logger: Logger; entries: Array<{ level: string; args: any[] }> } {
  const entries: Array<{ level: string; args: any[] }> = [];
  const logger: Logger = {
    debug: (...args: any[]) => entries.push({ level: "debug", args }),
    info: (...args: any[]) => entries.push({ level: "info", args }),
    warn: (...args: any[]) => entries.push({ level: "warn", args }),
    error: (...args: any[]) => entries.push({ level: "error", args }),
    isDebugEnabled: () => true,
  };
  return { logger, entries };
}

describe("advanceCodePoint (#1582)", () => {
  it("advances by 2 across UTF-16 surrogate pairs and by 1 across BMP characters", () => {
    const sample = "a😀b🚀";
    // 'a' at 0 -> 1
    assert.equal(advanceCodePoint(sample, 0), 1);
    // '😀' at 1..2 -> 3
    assert.equal(advanceCodePoint(sample, 1), 3);
    // 'b' at 3 -> 4
    assert.equal(advanceCodePoint(sample, 3), 4);
    // '🚀' at 4..5 -> 6
    assert.equal(advanceCodePoint(sample, 4), 6);
    // At end -> length + 1
    assert.equal(advanceCodePoint(sample, sample.length), sample.length + 1);
  });

  it("handles lone surrogates safely by advancing by 1", () => {
    const loneHigh = "\ud83dx";
    assert.equal(advanceCodePoint(loneHigh, 0), 1);
  });
});

describe("addRedactionSpan (#1582)", () => {
  it("validates bounds and enforces hard span cap", () => {
    const spans: RedactionSpan[] = [];

    assert.equal(addRedactionSpan(spans, { start: -1, end: 3, replacement: "X" }, 10, 10), false);
    assert.equal(addRedactionSpan(spans, { start: 4, end: 4, replacement: "X" }, 10, 10), false);
    assert.equal(addRedactionSpan(spans, { start: 5, end: 3, replacement: "X" }, 10, 10), false);
    assert.equal(addRedactionSpan(spans, { start: 0.5, end: 3, replacement: "X" }, 10, 10), false);
    assert.equal(addRedactionSpan(spans, { start: 8, end: 11, replacement: "X" }, 10, 10), false);
    assert.equal(spans.length, 0);

    assert.equal(addRedactionSpan(spans, { start: 0, end: 3, replacement: "A" }, 2, 10), true);
    assert.equal(addRedactionSpan(spans, { start: 4, end: 7, replacement: "B" }, 2, 10), true);
    assert.equal(addRedactionSpan(spans, { start: 7, end: 9, replacement: "C" }, 2, 10), false);
    assert.equal(spans.length, 2);
  });

  it("exports expected default hard bounds", () => {
    assert.equal(DEFAULT_MAX_REDACTION_SPANS, 4096);
    assert.equal(DEFAULT_MAX_REGEX_MATCHES, 8192);
  });
});

describe("collectRegexMatches (#1582)", () => {
  it("collects matches without mutating caller regex lastIndex and supports non-global regexes", () => {
    const globalRe = /foo/g;
    globalRe.lastIndex = 7;
    const res1 = collectRegexMatches("foo bar foo baz foo", globalRe);
    assert.equal(res1.truncated, false);
    assert.deepEqual(
      res1.matches.map((m) => m.index),
      [0, 8, 16],
    );
    assert.equal(globalRe.lastIndex, 7, "caller lastIndex must remain untouched");

    const nonGlobalRe = /foo/;
    const res2 = collectRegexMatches("foo bar foo", nonGlobalRe);
    assert.equal(res2.truncated, false);
    assert.equal(res2.matches.length, 2);
  });

  it("enforces match-count cap as a ReDoS/pathological-input bound", () => {
    const huge = "a".repeat(20_000);
    const bounded = collectRegexMatches(huge, /a/g, 50);
    assert.equal(bounded.truncated, true);
    assert.equal(bounded.matches.length, 50);

    const defaultBounded = collectRegexMatches(huge, /a/g);
    assert.equal(defaultBounded.truncated, true);
    assert.equal(defaultBounded.matches.length, DEFAULT_MAX_REGEX_MATCHES);
  });

  it("advances zero-length matches safely across UTF-16 surrogate pairs without splitting code points", () => {
    const input = "😀a🚀";
    const { matches, truncated } = collectRegexMatches(input, /(?:)/g, 100);
    assert.equal(truncated, false);
    // Indices should be 0 (before 😀), 2 (before a), 3 (before 🚀), 5 (end) — never 1 or 4!
    assert.deepEqual(
      matches.map((m) => m.index),
      [0, 2, 3, 5],
    );
  });
});

describe("renderRedactionSpans (#1582)", () => {
  it("renders unsorted disjoint and touching spans in a single pass", () => {
    const input = "0123456789";
    const spans: RedactionSpan[] = [
      { start: 6, end: 8, replacement: "[B]" },
      { start: 2, end: 4, replacement: "[A]" },
      { start: 4, end: 6, replacement: "[T]" },
    ];
    assert.equal(renderRedactionSpans(input, spans), "01[A][T][B]89");
  });

  it("merges overlapping spans and prefers longest span at identical start so zero secret bytes leak", () => {
    const input = "xxabcdefghi__";
    // Overlapping spans: [2, 8) ("abcdef") and [5, 11) ("defghi") -> merged to [2, 11)
    const partial = renderRedactionSpans(input, [
      { start: 2, end: 8, replacement: "[REDACTED]" },
      { start: 5, end: 11, replacement: "[REDACTED]" },
    ]);
    assert.equal(partial, "xx[REDACTED]__");

    // Same-start spans: [2, 6) vs [2, 11) -> longest [2, 11) wins
    const sameStart = renderRedactionSpans(input, [
      { start: 2, end: 6, replacement: "[SHORT]" },
      { start: 2, end: 11, replacement: "[LONG]" },
    ]);
    assert.equal(sameStart, "xx[LONG]__");

    // Contained inner span [4, 7) absorbed by outer [2, 11)
    const contained = renderRedactionSpans(input, [
      { start: 4, end: 7, replacement: "[INNER]" },
      { start: 2, end: 11, replacement: "[OUTER]" },
    ]);
    assert.equal(contained, "xx[OUTER]__");
  });

  it("preserves UTF-16 surrogate pairs surrounding redacted spans", () => {
    const input = "🔐secret1234🚀";
    const start = input.indexOf("secret1234");
    const out = renderRedactionSpans(input, [
      { start, end: start + "secret1234".length, replacement: "[MASKED]" },
    ]);
    assert.equal(out, "🔐[MASKED]🚀");
  });
});

describe("SecretVault span-based redaction regressions (#1582)", () => {
  it("handles zero-length custom regexes and UTF-16 surrogate pairs without hanging or corruption", () => {
    const { logger } = createFakeLogger();
    const secretVal = ["my", "secret", "token", "9999"].join("_");
    const vault = createSecretVault({
      loadConfigFiles: false,
      env: { APP_SECRET: secretVal },
      entries: [
        // Pathological zero-length pattern must not hang or corrupt emojis
        { pattern: "(?=x)", mode: "replace", replacement: "[ZERO]" },
      ],
      log: logger,
    });

    const input = `😀x ${secretVal} 🚀`;
    const obf = vault.obfuscateText(input);
    assert.ok(!obf.includes(secretVal));
    assert.ok(obf.startsWith("😀x "));
    assert.ok(obf.endsWith(" 🚀"));
    assert.equal(vault.restoreText(obf), input);
  });

  it("does not register a one-way replaced URL password into the reversible vault map", () => {
    const { logger } = createFakeLogger();
    const oneWayPass = ["never", "reverse", "pass42"].join("-");
    const vault = createSecretVault({
      loadConfigFiles: false,
      env: {},
      entries: [{ value: oneWayPass, mode: "replace", replacement: "[SCRUBBED]" }],
      log: logger,
    });

    const url = `postgres://alice:${oneWayPass}@db.internal:5432/app`;
    const obf = vault.obfuscateText(url);
    assert.equal(obf, "postgres://alice:[SCRUBBED]@db.internal:5432/app");
    assert.equal(vault.getPlaceholder(oneWayPass), undefined);
    assert.equal(vault.reversibleCount, 0);
  });

  it("caps spans gracefully on repetitive secret floods and logs a warning", () => {
    const { logger, entries } = createFakeLogger();
    const secretVal = ["flood", "secret", "1234"].join("_");
    const vault = createSecretVault({
      loadConfigFiles: false,
      env: { FLOOD_TOKEN: secretVal },
      log: logger,
    });

    const input = Array.from({ length: DEFAULT_MAX_REDACTION_SPANS + 20 }, () => secretVal).join(" ");
    const obf = vault.obfuscateText(input);
    const placeholder = vault.getPlaceholder(secretVal)!;
    assert.ok(placeholder);
    // Exactly DEFAULT_MAX_REDACTION_SPANS occurrences replaced
    const replacedCount = obf.split(placeholder).length - 1;
    assert.equal(replacedCount, DEFAULT_MAX_REDACTION_SPANS);
    assert.ok(
      entries.some((e) => e.level === "warn" && e.args[0] === "secret_obfuscation_span_cap_reached"),
      "must log warning when hard span cap is reached",
    );
  });
});
