import { it } from "node:test";
import assert from "node:assert/strict";
import { parseModelOverride, mergeModelOverride } from "../../../extensions/orchestrator/parse-model-override.js";

it("parseModelOverride splits provider/model on the first slash", () => {
  const cases: Array<[string | undefined, ReturnType<typeof parseModelOverride>]> = [
    [undefined, undefined],
    ["   ", undefined],
    ["litellm/", undefined],
    ["claude-opus-4", { model: "claude-opus-4" }],
    ["/claude", { model: "/claude" }],
    ["  litellm / claude  ", { provider: "litellm", model: "claude" }],
    ["litellm/org/model-name", { provider: "litellm", model: "org/model-name" }],
  ];
  for (const [input, expected] of cases) assert.deepStrictEqual(parseModelOverride(input), expected, String(input));
});

it("mergeModelOverride lets the task win per field", () => {
  const explicit = { model: "claude", provider: "litellm" };
  assert.deepStrictEqual(mergeModelOverride({}, explicit), explicit);
  assert.deepStrictEqual(mergeModelOverride({ model: "gpt-5" }, explicit), { model: "gpt-5", provider: "litellm" });
  assert.deepStrictEqual(mergeModelOverride({ model: "openai/gpt-5" }, explicit), { model: "gpt-5", provider: "openai" });
});
