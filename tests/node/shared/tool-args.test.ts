import assert from "node:assert/strict";
import { test } from "node:test";
import { clampTo, tolerantArgs, wordsTo } from "../../../extensions/shared/tool-args.ts";

const send = tolerantArgs({
  aliases: { prompt: ["message", "text"] },
  values: { priority: wordsTo({ urgent: true }), max: clampTo(200, 20000) },
});

test("fills a missing argument from its other name", () => {
  assert.deepEqual(send({ target: "a", message: "hi" }), { target: "a", prompt: "hi" });
});

test("never overwrites an argument, and does not choose between two candidates", () => {
  assert.deepEqual(send({ prompt: "keep", message: "other" }), { prompt: "keep", message: "other" });
  assert.deepEqual(send({ message: "one", text: "two" }), { message: "one", text: "two" });
});

test("changes only the values it knows", () => {
  assert.deepEqual(send({ prompt: "x", priority: "Urgent", max: 50000 }), { prompt: "x", priority: true, max: 20000 });
  assert.deepEqual(send({ prompt: "x", priority: "constructor", max: "many" }), { prompt: "x", priority: "constructor", max: "many" });
  assert.equal(send("not an object"), "not an object");
});
