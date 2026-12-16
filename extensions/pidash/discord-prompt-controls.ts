/**
 * The action rows and modal builders a question gets in Discord.
 *
 * - `confirm` prompts get Approve / Deny buttons.
 * - `select` prompts with `<= 5` options get one row of direct option buttons
 *   (and a second row with an `Other…` modal button ONLY when `prompt.freeText` is true).
 * - `select` prompts with `> 5` options get a `StringSelectMenuBuilder` (capped at 25)
 *   (and a second row with an `Other…` modal button ONLY when `prompt.freeText` is true).
 * - Free-text prompts (`input` / 0 options) get a `Reply with text…` button opening a
 *   Discord `ModalBuilder` bound to `prompt.id`.
 *
 * The free-text modal control is offered ONLY when the asking side accepts an answer outside its
 * options (`prompt.freeText`, i.e. `ask_user`). A bridged prompt validates the answer against
 * what it offered and ignores anything else (`extensions/shared/ui-bridge.ts`), so a modal there
 * reported success and stranded the approval.
 *
 * Pure except for the log lines — the discord.js builders are injected — so the controls and
 * modals are asserted without a Discord client.
 */

import { createHash } from "node:crypto";
import { createLogger } from "../shared/logger.ts";
import type { PendingPrompt } from "../shared/chat/chat-prompts.ts";
import { truncateLine } from "./discord-format.ts";

const log = createLogger("pidash-prompt-controls");

/** The discord.js constructors this module touches (`any`: the shape is the builder chain). */
export interface PromptControlBuilders {
  ActionRowBuilder: any;
  ButtonBuilder: any;
  ButtonStyle: any;
  StringSelectMenuBuilder: any;
}

/** The discord.js constructors used to build an `ask_user` free-text Modal. */
export interface PromptModalBuilders {
  ActionRowBuilder: any;
  ModalBuilder: any;
  TextInputBuilder: any;
  TextInputStyle: any;
}

/** What the rows and modal need from a prompt. */
export type PromptControlInput = Pick<PendingPrompt, "id" | "method" | "options" | "freeText">;

/** Parsed prompt interaction custom ID. */
export type ParsedPromptCustomId =
  | { kind: "modal-open"; promptId: string }
  | { kind: "modal-submit"; promptId: string }
  | { kind: "answer"; promptId: string; choice: string };

/** Discord allows at most 5 buttons in a single action row. */
export const MAX_OPTION_BUTTONS = 5;

/** Discord caps a select menu at 25 options. The select value is the index into
 *  `prompt.options`, so showing the first 25 keeps them valid answers for the rest. */
const MAX_OPTIONS = 25;

/** Parse a prompt button, select menu, or modal custom ID. */
export function parsePromptCustomId(customId: string): ParsedPromptCustomId | null {
  const modalOpen = customId.match(/^answer-modal:([^:]+)$/);
  if (modalOpen) return { kind: "modal-open", promptId: modalOpen[1]! };
  const modalSubmit = customId.match(/^answer-submit:([^:]+)$/);
  if (modalSubmit) return { kind: "modal-submit", promptId: modalSubmit[1]! };
  const answer = customId.match(/^answer:([^:]+):(.+)$/);
  if (answer) return { kind: "answer", promptId: answer[1]!, choice: answer[2]! };
  return null;
}

/** Build the Discord Modal popup bound to a specific `promptId` for free-text / custom replies. */
export function buildPromptModal(prompt: PromptControlInput, builders: PromptModalBuilders): any {
  const { ActionRowBuilder, ModalBuilder, TextInputBuilder, TextInputStyle } = builders;
  const isCustomOption = prompt.options.length > 0;
  log.debug("prompt modal built", {
    id: prompt.id,
    optionCount: prompt.options.length,
    freeText: prompt.freeText === true,
  });
  return new ModalBuilder()
    .setCustomId(`answer-submit:${prompt.id}`)
    .setTitle(isCustomOption ? "Custom reply" : "Your answer")
    .addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId("value")
          .setLabel(isCustomOption ? "Custom reply" : "Your answer")
          .setPlaceholder("Type your answer…")
          .setStyle(TextInputStyle.Paragraph)
          .setRequired(true)
          .setMaxLength(1800),
      ),
    );
}

/**
 * Approve/Deny for confirm, Buttons for `<= 5` options, Select Menu for `> 5` options
 * (plus `Other…` modal button only when `freeText` is true), or `Reply with text…`
 * modal button alone when there are no selectable options.
 */
export function buildPromptControls(prompt: PromptControlInput, builders: PromptControlBuilders): any[] {
  const { ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder } = builders;
  const optionCount = prompt.options.length;
  const freeText = prompt.freeText === true;
  const decided = (set: string, extra: Record<string, unknown> = {}) =>
    log.debug("prompt controls chosen", { id: prompt.id, set, optionCount, freeText, ...extra });
  const modalRow = (label: string) => new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`answer-modal:${prompt.id}`)
      .setLabel(label)
      .setStyle(ButtonStyle.Primary),
  );

  if (prompt.method === "confirm") {
    decided("confirm");
    return [new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`answer:${prompt.id}:yes`).setLabel("Approve").setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`answer:${prompt.id}:no`).setLabel("Deny").setStyle(ButtonStyle.Danger),
    )];
  }
  if (optionCount > 0 && optionCount <= MAX_OPTION_BUTTONS) {
    const optionRow = new ActionRowBuilder().addComponents(
      ...prompt.options.map((option: string, i: number) =>
        new ButtonBuilder()
          .setCustomId(`answer:${prompt.id}:${i + 1}`)
          .setLabel(truncateLine(option, 80) || `Option ${i + 1}`)
          .setStyle(ButtonStyle.Secondary),
      ),
    );
    if (!freeText) {
      decided("buttons");
      return [optionRow];
    }
    decided("buttons+modal");
    return [optionRow, modalRow("Other…")];
  }
  if (optionCount > MAX_OPTION_BUTTONS) {
    const shown = Math.min(optionCount, MAX_OPTIONS);
    const truncation = optionCount > MAX_OPTIONS ? { shown, truncated: true } : {};
    const menu = new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(`answer:${prompt.id}:select`)
        .setPlaceholder("Choose an option")
        .addOptions(prompt.options.slice(0, shown).map((option: string, i: number) => ({
          label: truncateLine(option, 100) || `Option ${i + 1}`,
          value: String(i),
        }))),
    );
    if (!freeText) {
      decided("select", truncation);
      return [menu];
    }
    decided("select+modal", truncation);
    return [menu, modalRow("Other…")];
  }
  // Nothing to pick (a free-text question): a modal beats "type your answer as a chat message".
  decided("modal-only");
  return [modalRow("Reply with text…")];
}

export type SessionHeaderControlBuilders = Pick<
  PromptControlBuilders,
  "ActionRowBuilder" | "ButtonBuilder" | "ButtonStyle"
>;

export interface SessionHeaderControlInput {
  sessionId: string;
  working: boolean;
  ended?: boolean;
}

/** Deterministic 6-char hex tag for header button customIds (stays well under Discord's 100-char limit). */
export function headerButtonSessionTag(sessionId: string): string {
  return createHash("sha256").update(sessionId).digest("hex").slice(0, 6);
}

/**
 * Build the one-tap action row for the live pinned Session Header Card (#1828):
 * `⏹ Abort` (enabled only while running), `📋 Tasks`, and `🔀 Diff`.
 */
export function buildSessionHeaderControls(
  input: SessionHeaderControlInput,
  builders: SessionHeaderControlBuilders,
): any[] {
  const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = builders;
  const tag = headerButtonSessionTag(input.sessionId);
  const ended = input.ended === true;
  const abortDisabled = ended || !input.working;

  log.debug("session header controls built", {
    tag,
    working: input.working,
    ended,
    abortDisabled,
  });

  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`header-abort:${tag}`)
        .setLabel("⏹ Abort")
        .setStyle(ButtonStyle.Danger)
        .setDisabled(abortDisabled),
      new ButtonBuilder()
        .setCustomId(`header-tasks:${tag}`)
        .setLabel("📋 Tasks")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(ended),
      new ButtonBuilder()
        .setCustomId(`header-diff:${tag}`)
        .setLabel("🔀 Diff")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(ended),
    ),
  ];
}
