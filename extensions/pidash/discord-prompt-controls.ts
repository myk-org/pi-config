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

import { createLogger } from "../shared/logger.ts";
import type { PendingPrompt } from "../shared/chat/chat-prompts.ts";
import type { DiscordTaskRecord } from "./discord-commands.ts";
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

// ── Interactive `/tasks` controls & completion Modal (#1846) ────────────────

/** Matches `COMPLETION_NOTE_MAX` in `TasksPanel.tsx` and `extensions/pitasks/index.ts`. */
export const TASK_COMPLETION_NOTE_MAX = 200;

/** Cap inline Complete buttons to 2 action rows (10 buttons) to keep mobile replies clean. */
export const MAX_TASK_COMPLETE_BUTTONS = 10;

export type ParsedTaskCustomId =
  | { kind: "complete-modal-open"; taskId: string }
  | { kind: "complete-modal-submit"; taskId: string; token?: string };

/** Parse a `/tasks` completion button or modal custom ID. */
export function parseTaskCustomId(customId: string): ParsedTaskCustomId | null {
  const open = customId.match(/^task-complete-modal:([^:]+)$/);
  if (open) return { kind: "complete-modal-open", taskId: open[1]! };
  const submitWithToken = customId.match(/^task-complete-submit:([^:]+):([^:]+)$/);
  if (submitWithToken) {
    return { kind: "complete-modal-submit", taskId: submitWithToken[1]!, token: submitWithToken[2]! };
  }
  const submit = customId.match(/^task-complete-submit:([^:]+)$/);
  if (submit) return { kind: "complete-modal-submit", taskId: submit[1]! };
  return null;
}

/**
 * Build interactive Complete buttons ONLY for open `[you]` user-assigned tasks.
 * Agent (`[llm]`) and already-completed/deleted tasks never receive a Complete button.
 */
export function buildTaskControls(
  tasks: ReadonlyArray<DiscordTaskRecord>,
  builders: PromptControlBuilders,
): any[] {
  const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = builders;
  const userOpen = tasks.filter((t) => {
    if (!t || t.assignee !== "user") return false;
    if (t.status === "completed" || t.status === "deleted") return false;
    const id = String(t.id ?? "").trim();
    return id.length > 0 && !id.includes(":") && id.length <= 60;
  });
  if (userOpen.length === 0) return [];

  const capped = userOpen.slice(0, MAX_TASK_COMPLETE_BUTTONS);
  const rows: any[] = [];
  for (let i = 0; i < capped.length; i += MAX_OPTION_BUTTONS) {
    const slice = capped.slice(i, i + MAX_OPTION_BUTTONS);
    rows.push(
      new ActionRowBuilder().addComponents(
        ...slice.map((t) => {
          const id = String(t.id).trim();
          const subject = String(t.subject ?? "").trim();
          const label = subject
            ? truncateLine(`✓ #${id}: ${subject}`, 80)
            : `✓ Complete #${id}`;
          return new ButtonBuilder()
            .setCustomId(`task-complete-modal:${id}`)
            .setLabel(label)
            .setStyle(ButtonStyle.Success);
        }),
      ),
    );
  }
  log.debug("task controls built", { openUserTasks: userOpen.length, buttons: capped.length });
  return rows;
}

/** Build the Discord Modal popup for completing a `[you]` task with an optional completion note. */
export function buildTaskCompleteModal(
  task: { id: string; subject?: string; token?: string },
  builders: PromptModalBuilders,
): any {
  const { ActionRowBuilder, ModalBuilder, TextInputBuilder, TextInputStyle } = builders;
  const id = String(task.id).trim();
  const token = typeof task.token === "string" && task.token.trim() && !task.token.includes(":")
    ? task.token.trim()
    : null;
  const customId = token ? `task-complete-submit:${id}:${token}` : `task-complete-submit:${id}`;
  const title = truncateLine(`Complete task #${id}`, 45);
  const placeholder = task.subject
    ? truncateLine(`Optional note for "${task.subject}"…`, 100)
    : "Optional completion note for the agent…";
  log.debug("task complete modal built", { id, hasToken: token !== null });
  return new ModalBuilder()
    .setCustomId(customId)
    .setTitle(title)
    .addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId("completion_note")
          .setLabel("Completion note (optional)")
          .setPlaceholder(placeholder)
          .setStyle(TextInputStyle.Paragraph)
          .setRequired(false)
          .setMaxLength(TASK_COMPLETION_NOTE_MAX),
      ),
    );
}

// ── Guarded `/worktrees` removal confirmation controls (#1846) ──────────────

export type ParsedWorktreeCustomId =
  | { kind: "remove-confirm"; token: string; force: boolean }
  | { kind: "remove-cancel"; token: string };

/** Parse a `/worktrees` removal confirmation button custom ID. */
export function parseWorktreeCustomId(customId: string): ParsedWorktreeCustomId | null {
  const confirm = customId.match(/^wt-remove-(confirm|force):([^:]+)$/);
  if (confirm) {
    return { kind: "remove-confirm", token: confirm[2]!, force: confirm[1] === "force" };
  }
  const cancel = customId.match(/^wt-remove-cancel:([^:]+)$/);
  if (cancel) return { kind: "remove-cancel", token: cancel[1]! };
  return null;
}

/** Build Confirm Remove (or Force Remove) + Cancel buttons for guarded worktree removal. */
export function buildWorktreeRemoveConfirmControls(
  token: string,
  opts: { force?: boolean },
  builders: PromptControlBuilders,
): any[] {
  const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = builders;
  const force = opts.force === true;
  log.debug("worktree remove confirm controls built", { force });
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`${force ? "wt-remove-force" : "wt-remove-confirm"}:${token}`)
        .setLabel(force ? "Force Remove" : "Confirm Remove")
        .setStyle(ButtonStyle.Danger),
      new ButtonBuilder()
        .setCustomId(`wt-remove-cancel:${token}`)
        .setLabel("Cancel")
        .setStyle(ButtonStyle.Secondary),
    ),
  ];
}
