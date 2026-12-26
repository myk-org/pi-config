/** How `/pi-config-settings` shows a setting: its name in words, its value and where the value comes from. */

import type { Theme } from "@earendil-works/pi-coding-agent";
import { type SettingItem, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { SETTINGS_KEYS, SOURCE_WORDS, type SettingSource } from "./project-settings.js";
import { readableName } from "./settings-tui-helpers.js";

/** A list row. The list component only knows the `SettingItem` part. */
export interface SettingRow extends SettingItem {
  source: SettingSource;
  /** Shown in the project scope, but can be changed only globally. */
  globalOnly: boolean;
}

/** Green for the project, blue for global, as in PiDash. */
const SCOPE_COLORS = { project: "success", global: "mdLink" } as const;

const SOURCE_COLORS = { P: SCOPE_COLORS.project, G: SCOPE_COLORS.global, "P+G": "syntaxVariable", E: "warning", D: "dim" } as const satisfies Record<SettingSource, string>;

/** The theme with borders and highlights in the color of the scope, so that the whole screen shows what is being changed. */
export function scopeTheme(theme: Theme, scope: keyof typeof SCOPE_COLORS): Theme {
  const scoped: Theme = Object.create(theme);
  scoped.fg = (color, text) => theme.fg(color === "border" || color === "accent" ? SCOPE_COLORS[scope] : color, text);
  return scoped;
}

export function sourceWord(source: SettingSource, theme: Pick<Theme, "fg">): string {
  return theme.fg(SOURCE_COLORS[source], SOURCE_WORDS[source]);
}

const shownValue = (text: string): string => (text === "true" ? "on" : text === "false" ? "off" : text);

/** The visible part of a list with the selected row near the middle. */
export function listWindow(total: number, selected: number, rows: number): { start: number; end: number } {
  const start = Math.max(0, Math.min(selected - Math.floor(rows / 2), total - rows));
  return { start, end: Math.min(total, start + rows) };
}

/** `❯ Backup model failover     on      global` in columns, with the category in front while searching. */
export function renderSettingRows(
  theme: Theme,
  rows: readonly SettingRow[],
  window: { start: number; end: number },
  options: { width: number; selected: number; focused: boolean; categoryOf?: (key: string) => string },
): string[] {
  const { width, selected, focused, categoryOf } = options;
  const longestWord = Math.max(...rows.map((row) => visibleWidth(row.globalOnly ? "global only" : SOURCE_WORDS[row.source])), 0);
  // In a narrow pane the name and the value matter more than where the value comes from.
  const wordWidth = width - longestWord >= 27 ? longestWord : 0;
  const maxNameWidth = Math.max(8, Math.min(width - wordWidth - 11, Math.max(16, Math.floor((width - wordWidth) * 0.65))));
  const fullPrefix = (row: SettingRow): string => {
    const category = categoryOf?.(row.id);
    // `Coms › Coms peer sandbox` would say it twice.
    return !category || readableName(row.id).toLowerCase().startsWith(category.toLowerCase()) ? "" : `${category} › `;
  };
  // The name matters more than the category.
  const fits = rows.every((row) => visibleWidth(fullPrefix(row) + readableName(row.id)) <= maxNameWidth);
  const prefix = fits ? fullPrefix : () => "";
  const longest = Math.max(...rows.map((row) => visibleWidth(prefix(row) + readableName(row.id))), 0);
  const nameWidth = Math.min(longest, maxNameWidth);
  const valueWidth = Math.max(4, width - nameWidth - wordWidth - 7);
  return rows.slice(window.start, window.end).map((row, i) => {
    const isSelected = window.start + i === selected;
    const changed = row.source !== "D";
    const cursor = isSelected ? theme.fg(focused ? "accent" : "dim", "❯") : " ";
    const name = theme.fg("dim", prefix(row)) + theme.fg(row.globalOnly ? "dim" : isSelected ? "accent" : "text", readableName(row.id));
    const value = theme.fg(changed && !row.globalOnly ? "text" : "dim", shownValue(row.currentValue));
    const word = wordWidth === 0 ? "" : row.globalOnly ? theme.fg("dim", "global only") : sourceWord(row.source, theme);
    const cell = (text: string, cellWidth: number): string => {
      const cut = truncateToWidth(text, cellWidth, "…");
      return cut + " ".repeat(Math.max(0, cellWidth - visibleWidth(cut)));
    };
    return truncateToWidth(` ${cursor} ${cell(name, nameWidth)}  ${cell(value, valueWidth)} ${word}`, width, "");
  });
}

/** What the selected setting does, below the list. */
export function renderSettingDetails(theme: Theme, row: SettingRow, width: number): string[] {
  const def = SETTINGS_KEYS[row.id];
  if (!def) return [];
  const text = wrapTextWithAnsi(def.description, Math.max(1, width - 2));
  const description = text.length > 3 ? [...text.slice(0, 2), `${truncateToWidth(text[2]!, width - 4, "")}…`] : text;
  const facts = [row.id, `default ${defaultText(def.default)}`, ...(def.env ? [def.env] : [])].join(" · ");
  return [
    theme.fg("border", "─".repeat(Math.max(0, width))),
    ...description.map((line) => ` ${line}`),
    ` ${theme.fg("dim", truncateToWidth(facts, Math.max(1, width - 2), "…"))}`,
  ];
}

function defaultText(value: unknown): string {
  if (value === undefined || value === "" || (typeof value === "object" && (value === null || Object.keys(value).length === 0))) return "empty";
  return shownValue(typeof value === "object" ? JSON.stringify(value) : String(value));
}
