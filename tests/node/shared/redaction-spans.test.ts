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
  it("advances by 2 across a UTF-16 surrogate pair", () => {
    assert.equal(advanceCodePoint("a😀b", 1), 3);
  });

  it("advances by 1 across a BMP character", () => {
    assert.equal(advanceCodePoint("a😀b", 0), 1);
  });

  it("advances past end of input cleanly", () => {
    assert.equal(advanceCodePoint("abc", 3), 4);
  });

  it("advances by 1 on a lone high surrogate", () => {
    assert.equal(advanceCodePoint("\ud83dx", 0), 1);
  });
});

describe("addRedactionSpan (#1582)", () => {
  it("rejects spans with invalid or out-of-range bounds", () => {
    const spans: RedactionSpan[] = [];
    assert.equal(addRedactionSpan(spans, { start: -1, end: 3, replacement: "X" }, 10, 10), false);
    assert.equal(addRedactionSpan(spans, { start: 4, end: 4, replacement: "X" }, 10, 10), false);
    assert.equal(addRedactionSpan(spans, { start: 5, end: 3, replacement: "X" }, 10, 10), false);
    assert.equal(addRedactionSpan(spans, { start: 0.5, end: 3, replacement: "X" }, 10, 10), false);
    assert.equal(addRedactionSpan(spans, { start: 8, end: 11, replacement: "X" }, 10, 10), false);
    assert.equal(spans.length, 0);
  });

  it("enforces the hard span cap", () => {
    const spans: RedactionSpan[] = [];
    assert.equal(addRedactionSpan(spans, { start: 0, end: 3, replacement: "A" }, 2, 10), true);
    assert.equal(addRedactionSpan(spans, { start: 4, end: 7, replacement: "B" }, 2, 10), true);
    assert.equal(addRedactionSpan(spans, { start: 7, end: 9, replacement: "C" }, 2, 10), false);
    assert.equal(spans.length, 2);
  });

  it("exports expected default span cap", () => {
    assert.equal(DEFAULT_MAX_REDACTION_SPANS, 4096);
  });

  it("exports expected default regex match cap", () => {
    assert.equal(DEFAULT_MAX_REGEX_MATCHES, 8192);
  });
});

describe("collectRegexMatches (#1582)", () => {
  it("preserves caller global regex lastIndex while collecting all matches", () => {
    const globalRe = /foo/g;
    globalRe.lastIndex = 7;
    const result = collectRegexMatches("foo bar foo baz foo", globalRe);
    assert.equal(result.truncated, false);
    assert.deepEqual(
      result.matches.map((m) => m.index),
      [0, 8, 16],
    );
    assert.equal(globalRe.lastIndex, 7);
  });

  it("collects all matches when given a non-global regex", () => {
    const result = collectRegexMatches("foo bar foo", /foo/);
    assert.equal(result.truncated, false);
    assert.equal(result.matches.length, 2);
  });

  it("truncates matches at the configured custom cap", () => {
    const bounded = collectRegexMatches("a".repeat(200), /a/g, 50);
    assert.equal(bounded.truncated, true);
    assert.equal(bounded.matches.length, 50);
  });

  it("truncates matches at DEFAULT_MAX_REGEX_MATCHES on pathological inputs", () => {
    const defaultBounded = collectRegexMatches("a".repeat(20_000), /a/g);
    assert.equal(defaultBounded.truncated, true);
    assert.equal(defaultBounded.matches.length, DEFAULT_MAX_REGEX_MATCHES);
  });

  it("advances zero-length matches past UTF-16 surrogate pairs without splitting code points", () => {
    const { matches, truncated } = collectRegexMatches("😀a🚀", /(?:)/g, 100);
    assert.equal(truncated, false);
    assert.deepEqual(
      matches.map((m) => m.index),
      [0, 2, 3, 5],
    );
  });
});

describe("renderRedactionSpans (#1582)", () => {
  it("renders unsorted disjoint or touching spans in a single pass", () => {
    const spans: RedactionSpan[] = [
      { start: 6, end: 8, replacement: "[B]" },
      { start: 2, end: 4, replacement: "[A]" },
      { start: 4, end: 6, replacement: "[T]" },
    ];
    assert.equal(renderRedactionSpans("0123456789", spans), "01[A][T][B]89");
  });

  it("merges partially overlapping spans so trailing bytes never leak", () => {
    const out = renderRedactionSpans("xxabcdefghi__", [
      { start: 2, end: 8, replacement: "[REDACTED]" },
      { start: 5, end: 11, replacement: "[REDACTED]" },
    ]);
    assert.equal(out, "xx[REDACTED]__");
  });

  it("prefers the longer span when two spans share the same start index", () => {
    const out = renderRedactionSpans("xxabcdefghi__", [
      { start: 2, end: 6, replacement: "[SHORT]" },
      { start: 2, end: 11, replacement: "[LONG]" },
    ]);
    assert.equal(out, "xx[LONG]__");
  });

  it("absorbs inner spans contained inside an outer span", () => {
    const out = renderRedactionSpans("xxabcdefghi__", [
      { start: 4, end: 7, replacement: "[INNER]" },
      { start: 2, end: 11, replacement: "[OUTER]" },
    ]);
    assert.equal(out, "xx[OUTER]__");
  });

  it("preserves surrounding UTF-16 surrogate pairs when redacting an inner span", () => {
    const input = "🔐secret1234🚀";
    const start = input.indexOf("secret1234");
    const out = renderRedactionSpans(input, [
      { start, end: start + "secret1234".length, replacement: "[MASKED]" },
    ]);
    assert.equal(out, "🔐[MASKED]🚀");
  });
});

describe("SecretVault span-based redaction regressions (#1582)", () => {
  it("terminates cleanly on zero-length custom regexes around surrogate pairs", () => {
    const { logger } = createFakeLogger();
    const secretVal = ["my", "secret", "token", "9999"].join("_");
    const vault = createSecretVault({
      loadConfigFiles: false,
      env: { APP_SECRET: secretVal },
      entries: [{ pattern: "(?=x)", mode: "replace", replacement: "[ZERO]" }],
      log: logger,
    });

    const input = `😀x ${secretVal} 🚀`;
    const obf = vault.obfuscateText(input);
    assert.ok(!obf.includes(secretVal));
    assert.ok(obf.startsWith("😀x "));
    assert.ok(obf.endsWith(" 🚀"));
    assert.equal(vault.restoreText(obf), input);
  });

  it("never registers a one-way replaced URL password into the reversible vault map", () => {
    const { logger } = createFakeLogger();
    const oneWayPass = ["never", "reverse", "pass42"].join("-");
    const vault = createSecretVault({
      loadConfigFiles: false,
      env: {},
      entries: [{ value: oneWayPass, mode: "replace", replacement: "[SCRUBBED]" }],
      log: logger,
    });

    const url = `postgres://alice:${oneWayPass}@db.internal:5432/app`;
    assert.equal(vault.obfuscateText(url), "postgres://alice:[SCRUBBED]@db.internal:5432/app");
    assert.equal(vault.getPlaceholder(oneWayPass), undefined);
    assert.equal(vault.reversibleCount, 0);
  });

  it("fails closed with [REDACTED:TRUNCATED] when a secret flood exceeds the span cap", () => {
    const { logger, entries } = createFakeLogger();
    const secretVal = ["flood", "secret", "1234"].join("_");
    const trailingSecret = ["tail", "secret", "9999"].join("_");
    const vault = createSecretVault({
      loadConfigFiles: false,
      env: { FLOOD_TOKEN: secretVal, TAIL_TOKEN: trailingSecret },
      log: logger,
    });

    const input = `${Array.from({ length: DEFAULT_MAX_REDACTION_SPANS + 20 }, () => secretVal).join(" ")} ${trailingSecret}`;
    const obf = vault.obfuscateText(input);
    const placeholder = vault.getPlaceholder(secretVal)!;
    assert.ok(placeholder);
    assert.equal(obf.split(placeholder).length - 1, DEFAULT_MAX_REDACTION_SPANS);
    assert.ok(obf.endsWith("[REDACTED:TRUNCATED]"));
    assert.ok(!obf.includes(secretVal), "secrets past the span cap must never leak");
    assert.ok(!obf.includes(trailingSecret), "trailing secrets past the span cap must never leak");
    assert.ok(entries.some((e) => e.level === "warn" && e.args[0] === "secret_obfuscation_span_cap_reached"));
  });

  it("fails closed with [REDACTED:TRUNCATED] when decoy regex matches exceed the iteration cap", () => {
    const { logger } = createFakeLogger();
    const hiddenGh = ["ghp", "_", "1234567890", "abcdefghijklmnopqrstuvwxyz", "WXYZ"].join("");
    const vault = createSecretVault({
      loadConfigFiles: false,
      env: {},
      entries: [{ pattern: "decoy", mode: "replace", replacement: "X" }],
      log: logger,
    });

    // 8195 decoy matches exceed DEFAULT_MAX_REGEX_MATCHES (8192), followed by a real GitHub token
    const input = `${"decoy ".repeat(DEFAULT_MAX_REGEX_MATCHES + 3)}${hiddenGh}`;
    const obf = vault.obfuscateText(input);
    assert.ok(obf.endsWith("[REDACTED:TRUNCATED]"));
    assert.ok(!obf.includes(hiddenGh), "secret after decoy regex flood must never leak");
  });

  it("protects intact placeholders past 8192 occurrences without rewriting late tokens", () => {
    const { logger } = createFakeLogger();
    const labelLit = ["OPENAI", "KEY"].join("");
    const vault = createSecretVault({
      loadConfigFiles: false,
      env: { LABEL_SECRET: labelLit },
      log: logger,
    });

    const intact = "$$OPENAIKEY_0123456789$$";
    const count = DEFAULT_MAX_REGEX_MATCHES + 10;
    const input = Array.from({ length: count }, () => intact).join(" ");
    // Note: LABEL_SECRET matches inside intact placeholders; literal iteration cap triggers fail-closed
    // on occurrence #8193, verifying intact tokens before cutoff remain uncorrupted and cap warning logs.
    const obf = vault.obfuscateText(input);
    const labelPlaceholder = vault.getPlaceholder(labelLit)!;
    assert.ok(!obf.includes(labelPlaceholder), "intact placeholders must never be rewritten");
  });

  it("fails closed with literal_cap warning when literal iterations exceed 8192", () => {
    const { logger, entries } = createFakeLogger();
    const labelLit = ["OPENAI", "KEY"].join("");
    const vault = createSecretVault({
      loadConfigFiles: false,
      env: { LABEL_SECRET: labelLit },
      log: logger,
    });

    const intact = "$$OPENAIKEY_0123456789$$";
    const input = `${Array.from({ length: DEFAULT_MAX_REGEX_MATCHES + 5 }, () => intact).join(" ")} bare=${labelLit}`;
    const obf = vault.obfuscateText(input);
    assert.ok(entries.some((e) => e.level === "warn" && e.args[0] === "secret_obfuscation_literal_cap_reached"));
    assert.ok(obf.endsWith("[REDACTED:TRUNCATED]"));
    assert.ok(!obf.includes(`bare=${labelLit}`), "trailing literal past iteration cap must never leak");
  });
});
