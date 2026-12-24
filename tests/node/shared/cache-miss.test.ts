/** Prompt-cache miss causes (#2093). */
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import {
  CACHE_IDLE_MS,
  clearCacheMissState,
  finishRequest,
  firstDifference,
  noteHistoryRewrite,
  recordRequest,
  snapshotRequest,
} from "../../../extensions/shared/cache-miss.js";

beforeEach(clearCacheMissState);

const user = (text: string) => ({ role: "user", content: text });
const SYSTEM = "You are Pi.\n\n<rules>\nBe brief.\n</rules>\n\n<codemode>\ngithub\n</codemode>";
const BASE = { system: SYSTEM, tools: [{ name: "read" }], messages: [user("one"), user("two")] };
const HIT = { input: 100, cacheRead: 20_000 };
const MISS = { input: 20_100, cacheRead: 0 };

/** Result of a second request that the provider answered without its cache. */
function causeOf(next: object, opts: { model?: string; afterMs?: number; before?: () => void } = {}) {
  recordRequest("s", BASE, "p/m", 0);
  finishRequest("s", HIT);
  opts.before?.();
  recordRequest("s", { ...BASE, ...next }, opts.model ?? "p/m", opts.afterMs ?? 1_000);
  return finishRequest("s", MISS);
}

describe("prompt cache miss cause", () => {
  const appended = { messages: [...BASE.messages, user("three")] };
  const cases: Array<[string, string, () => string | null]> = [
    ["a changed prompt section", "section:codemode", () => causeOf({ system: SYSTEM.replace("github", "github (connecting)") })],
    ["a removed prompt section", "section:rules", () => causeOf({ system: SYSTEM.replace(/<rules>[^]*<\/rules>\n\n/, "") })],
    ["changed untagged prompt text", "section:preamble", () => causeOf({ system: SYSTEM.replace("Pi.", "Pi!") })],
    ["a changed tool list", "tools", () => causeOf({ tools: [{ name: "write" }] })],
    ["a changed message", "message:user", () => causeOf({ messages: [user("ONE"), user("two")] })],
    ["a dropped message", "message:user", () => causeOf({ messages: [user("one")] })],
    ["a trimmed tool result", "trimming", () => causeOf({ messages: [user("[toolResult elided: tool=bash]"), user("two")] })],
    ["another model", "model", () => causeOf(appended, { model: "p/other" })],
    ["compaction", "compaction", () => causeOf({ messages: [user("summary")] }, { before: () => noteHistoryRewrite("s", "compaction") })],
    ["a branch switch", "branch", () => causeOf({ messages: [user("other")] }, { before: () => noteHistoryRewrite("s", "branch") })],
    ["a long pause", "idle", () => causeOf(appended, { afterMs: CACHE_IDLE_MS })],
    ["the provider when nothing changed", "provider", () => causeOf(appended)],
  ];
  for (const [name, expected, run] of cases) {
    it(`names ${name}`, () => assert.equal(run(), expected));
  }

  it("reports a hit when the repeated input was cached", () => {
    recordRequest("s", BASE, "p/m");
    finishRequest("s", HIT);
    recordRequest("s", { ...BASE, ...appended }, "p/m");
    assert.equal(finishRequest("s", { input: 50_000, cacheRead: 20_000 }), "hit");
  });

  it("does not judge a provider that never reported cached tokens", () => {
    for (let i = 0; i < 2; i++) {
      recordRequest("s", BASE, "p/m");
      assert.equal(finishRequest("s", MISS), null);
    }
  });

  it("does not judge a new provider by the caching of the previous one", () => {
    assert.equal(causeOf({}, { model: "other/m" }), null);
  });

  it("compares with the last answered request after a failed one", () => {
    recordRequest("s", BASE, "p/m", 0);
    finishRequest("s", HIT);
    recordRequest("s", { ...BASE, system: "other" }, "p/m", 1);
    assert.equal(finishRequest("s", {}), null);
    recordRequest("s", BASE, "p/m", 2);
    assert.equal(finishRequest("s", MISS), "provider");
  });
});

describe("request snapshot", () => {
  const same = (left: object, right: object) =>
    firstDifference(snapshotRequest(left, "m", 0)!, snapshotRequest(right, "m", 0)!);

  it("ignores cache markers that move between requests", () => {
    const marked = { role: "user", content: [{ type: "text", text: "two", cache_control: { type: "ephemeral" } }] };
    assert.equal(same({ ...BASE, messages: [user("one"), marked] }, BASE), null);
  });

  it("ignores Bedrock marker blocks that move between requests", () => {
    const text = (value: string) => ({ role: "user", content: [{ text: value }] });
    const marked = (value: string) => ({ role: "user", content: [{ text: value }, { cachePoint: { type: "default" } }] });
    assert.equal(same({ messages: [text("one"), marked("two")] }, { messages: [text("one"), text("two"), marked("three")] }), null);
  });

  it("names a prompt section that only moved", () => {
    const swapped = "You are Pi.\n\n<codemode>\ngithub\n</codemode>\n\n<rules>\nBe brief.\n</rules>";
    assert.equal(same(BASE, { ...BASE, system: swapped }), "section:codemode");
  });

  const shapes: Array<[string, (rules: string) => object]> = [
    ["OpenAI chat", (rules) => ({ messages: [{ role: "system", content: rules }, user("one")] })],
    ["OpenAI responses", (rules) => ({ instructions: rules, input: [user("one")] })],
    ["OpenAI developer message", (rules) => ({ input: [{ role: "developer", content: [{ type: "input_text", text: rules }] }, user("one")] })],
    ["Google", (rules) => ({ config: { systemInstruction: rules }, contents: [{ role: "user", parts: [{ text: "one" }] }] })],
  ];
  for (const [name, shape] of shapes) {
    it(`reads the ${name} payload shape`, () => {
      assert.equal(same(shape(SYSTEM), shape(SYSTEM.replace("brief", "long"))), "section:rules");
    });
  }

  it("keeps no prompt content", () => {
    const { sections, ...rest } = snapshotRequest(BASE, "m", 0)!;
    assert.doesNotMatch(JSON.stringify([rest, [...sections]]), /You are|brief|github|one|two/);
  });
});
