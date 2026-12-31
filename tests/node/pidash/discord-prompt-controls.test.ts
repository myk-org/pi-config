/**
 * The action rows a Discord question gets.
 *
 * A free-text control is offered ONLY when the asking side accepts an answer outside its options
 * (`freeText`, set by `ask_user`). A bridged prompt — an approval, a task confirmation — ignores
 * an unoffered select answer, so a modal there claimed success and stranded the prompt.
 *
 * The decisions are logged; the log assertions read the same file the writer resolved.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import {
  buildPromptControls,
  parsePromptCustomId,
  type PromptControlInput,
} from "../../../extensions/pidash/discord-prompt-controls.ts";

const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
} = createRequire(import.meta.url)("discord.js");
const builders = { ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder };

/** The serialized rows, so nothing here depends on a Discord client. */
function rows(prompt: PromptControlInput): any[] {
  return buildPromptControls(prompt, builders).map((row: any) => row.toJSON());
}

const BUTTON = 2;
const SELECT = 3;

describe("buildPromptControls", () => {
  it("keeps a <=5 option bridged approval to option buttons without a modal", () => {
    // A bridged approval ignores an answer that is not one of its options (ui-bridge), so a
    // modal button here would claim success and leave the agent blocked.
    const all = rows({ id: "a1", method: "select", options: ["Approve", "Deny"] });
    assert.equal(all.length, 1, "one row");
    assert.deepStrictEqual(all[0].components.map((c: any) => c.type), [BUTTON, BUTTON]);
    assert.deepStrictEqual(
      all[0].components.map((c: any) => [c.custom_id, c.label]),
      [["answer:a1:1", "Approve"], ["answer:a1:2", "Deny"]],
    );
    assert.ok(!all.some((row: any) => row.components.some((c: any) => String(c.custom_id).startsWith("answer-modal:"))));
  });

  it("truncates an approval with more options than a menu allows instead of stranding it", () => {
    // The select value is the index into the prompt options, so the first 25 are still valid
    // answers — a modal-only row left a bridged approval unanswerable.
    const many = Array.from({ length: 26 }, (_, i) => `option ${i}`);
    const all = rows({ id: "p4", method: "select", options: many });
    assert.equal(all.length, 1, "one row");
    assert.deepStrictEqual(all[0].components.map((c: any) => c.type), [SELECT]);
    assert.deepStrictEqual(
      all[0].components[0].options.map((o: any) => o.value),
      Array.from({ length: 25 }, (_, i) => String(i)),
    );
    assert.ok(!all.some((row: any) => row.components.some((c: any) => String(c.custom_id).startsWith("answer-modal:"))));
  });
});

describe("parsePromptCustomId & buildPromptModal", () => {
  it("parses answer button and select custom IDs and ignores unrelated IDs", () => {
    assert.deepStrictEqual(parsePromptCustomId("answer:ask-123:2"), {
      kind: "answer",
      promptId: "ask-123",
      choice: "2",
    });
    assert.deepStrictEqual(parsePromptCustomId("answer:ask-123:select"), {
      kind: "answer",
      promptId: "ask-123",
      choice: "select",
    });
    assert.equal(parsePromptCustomId("watch:session-1"), null);
  });
});
