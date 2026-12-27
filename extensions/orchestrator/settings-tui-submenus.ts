/**
 * Settings TUI submenu components — input, picker, multi-select, agent overrides.
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  Input,
  type SelectItem,
  SelectList,
  matchesKey,
  Key,
  truncateToWidth,
  fuzzyFilter,
} from "@earendil-works/pi-tui";
import type { Component, SelectListTheme } from "@earendil-works/pi-tui";
import { parseAdvisorModelSpec } from "./project-settings.js";
import type { AgentOverrideEntry, AgentOverrides, SettingsKeyDef } from "./project-settings.js";
import { createLogger } from "../shared/logger.js";
import { isThinkingLevel, THINKING_LEVELS } from "../shared/thinking-levels.js";
import { styleKeyHints } from "../shared/tui-frame.js";
import { wrapFooterHints } from "../shared/tui-overlay-primitives.js";

/** Pi's own list colors, but from the theme of the settings screen, which has the color of the open scope. */
function selectListTheme(theme: Theme): SelectListTheme {
  const accent = (text: string) => theme.fg("accent", text);
  const muted = (text: string) => theme.fg("muted", text);
  return { selectedPrefix: accent, selectedText: accent, description: muted, scrollInfo: muted, noMatch: muted };
}

const stringListLog = createLogger("settings_tui");

const THINKING_PICKER_ITEMS: SelectItem[] = [
  { value: "", label: "(inherit)", description: "Inherit agent frontmatter or parent session" },
  ...THINKING_LEVELS.map((level) => ({ value: level, label: level })),
  { value: "null", label: "null (inherit parent)", description: "Skip frontmatter and inherit parent session" },
];

// ── Input submenu component ─────────────────────────────────────────

export class InputSubmenu implements Component {
  private input: Input;
  private label: string;
  private hint: string;
  private done: (value?: string) => void;
  private theme: Theme;

  constructor(label: string, currentValue: string, hint: string, theme: Theme, done: (value?: string) => void) {
    this.label = label;
    this.hint = hint;
    this.done = done;
    this.theme = theme;
    this.input = new Input();
    this.input.setValue(currentValue === "(empty)" ? "" : currentValue);
    this.input.onSubmit = (val: string) => this.done(val);
    this.input.onEscape = () => this.done(undefined);
  }

  render(width: number): string[] {
    const t = this.theme;
    const lines: string[] = [];
    lines.push(truncateToWidth(`  ${t.fg("accent", t.bold(this.label))}`, width));
    lines.push(truncateToWidth(`  ${t.fg("dim", this.hint)}`, width));
    lines.push("");
    const inputLines = this.input.render(Math.max(10, width - 4));
    for (const line of inputLines) {
      lines.push(truncateToWidth(`  ${line}`, width));
    }
    lines.push("");
    lines.push(...wrapFooterHints("Enter save · Esc cancel", width, { style: (s) => styleKeyHints(t, s) }));
    return lines;
  }

  handleInput(data: string): void {
    this.input.handleInput(data);
  }

  invalidate(): void {}
}

// ── Number input submenu ────────────────────────────────────────────

export class NumberInputSubmenu implements Component {
  private input: Input;
  private label: string;
  private min?: number;
  private max?: number;
  private allowZero: boolean;
  private isInt: boolean;
  private error: string;
  private done: (value?: string) => void;
  private theme: Theme;

  constructor(
    label: string,
    currentValue: string,
    def: SettingsKeyDef,
    theme: Theme,
    done: (value?: string) => void,
  ) {
    this.label = label;
    this.min = def.min;
    this.max = def.max;
    this.allowZero = def.allow_zero === true;
    this.isInt = def.type === "int" || def.type === "port";
    this.error = "";
    this.done = done;
    this.theme = theme;
    this.input = new Input();
    this.input.setValue(currentValue);
    this.input.onSubmit = (val: string) => this.validate(val);
    this.input.onEscape = () => this.done(undefined);
  }

  private validate(val: string): void {
    const trimmed = val.trim();
    if (trimmed === "") {
      this.done(trimmed);
      return;
    }
    if (this.isInt && !/^-?\d+$/.test(trimmed)) {
      this.error = "Must be an integer";
      return;
    }
    const num = Number(trimmed);
    if (!Number.isFinite(num)) {
      this.error = "Invalid number";
      return;
    }
    if (this.isInt && !Number.isInteger(num)) {
      this.error = "Must be an integer";
      return;
    }
    const allowedZero = this.allowZero && num === 0;
    if (!allowedZero) {
      if (this.min !== undefined && num < this.min) {
        this.error = this.allowZero
          ? `Must be 0 (disabled) or ${this.min}-${this.max ?? "∞"}`
          : `Minimum: ${this.min}`;
        return;
      }
      if (this.max !== undefined && num > this.max) {
        this.error =
          this.allowZero && this.min !== undefined
            ? `Must be 0 (disabled) or ${this.min}-${this.max}`
            : `Maximum: ${this.max}`;
        return;
      }
    }
    this.done(trimmed);
  }

  render(width: number): string[] {
    const t = this.theme;
    const lines: string[] = [];
    lines.push(truncateToWidth(`  ${t.fg("accent", t.bold(this.label))}`, width));

    const constraints: string[] = [];
    if (this.allowZero) constraints.push("0 = disabled");
    if (this.min !== undefined) constraints.push(`min: ${this.min}`);
    if (this.max !== undefined) constraints.push(`max: ${this.max}`);
    if (this.isInt) constraints.push("integer");
    if (constraints.length > 0) {
      lines.push(truncateToWidth(`  ${t.fg("dim", `(${constraints.join(", ")})`)}`, width));
    }

    lines.push("");
    const inputLines = this.input.render(Math.max(10, width - 4));
    for (const line of inputLines) {
      lines.push(truncateToWidth(`  ${line}`, width));
    }

    if (this.error) {
      lines.push(truncateToWidth(`  ${t.fg("error", `⚠ ${this.error}`)}`, width));
    }
    lines.push("");
    lines.push(...wrapFooterHints("Enter save · Esc cancel", width, { style: (s) => styleKeyHints(t, s) }));
    return lines;
  }

  handleInput(data: string): void {
    this.error = "";
    this.input.handleInput(data);
  }

  invalidate(): void {}
}

// ── Picker submenu (SelectList + search Input) ──────────────────────

const CUSTOM_PICKER_SENTINEL = "\0__pi_custom_input__";

export interface PickerCustomInputOption {
  label: string;
  description?: string;
  hint: string;
  initialValue?: string;
}

export class PickerSubmenu implements Component {
  private searchInput: Input;
  private selectList: SelectList;
  private allItems: SelectItem[];
  private label: string;
  private done: (value?: string) => void;
  private theme: Theme;
  private customInput?: PickerCustomInputOption;
  private customItem?: SelectItem;
  private activeInput: InputSubmenu | null = null;

  constructor(
    label: string,
    items: SelectItem[],
    theme: Theme,
    done: (value?: string) => void,
    initialValue?: string,
    customInput?: PickerCustomInputOption,
  ) {
    this.label = label;
    this.done = done;
    this.theme = theme;
    this.customInput = customInput;

    const effectiveItems: SelectItem[] = [...items];
    const trimmedInitial = initialValue?.trim() ?? "";
    if (trimmedInitial !== "" && !effectiveItems.some((item) => item.value === trimmedInitial)) {
      effectiveItems.unshift({
        value: trimmedInitial,
        label: trimmedInitial,
        description: "configured",
      });
    }
    if (customInput) {
      this.customItem = {
        value: CUSTOM_PICKER_SENTINEL,
        label: customInput.label,
        description: customInput.description,
      };
      effectiveItems.push(this.customItem);
    }
    this.allItems = effectiveItems;

    this.searchInput = new Input();
    this.selectList = new SelectList(
      this.allItems,
      Math.max(1, Math.min(this.allItems.length, 15)),
      selectListTheme(this.theme),
    );
    if (initialValue !== undefined) {
      const target = trimmedInitial !== "" ? trimmedInitial : initialValue;
      const idx = this.allItems.findIndex((item) => item.value === target);
      if (idx >= 0) this.selectList.setSelectedIndex(idx);
    }
    this.selectList.onSelect = (item) => this.handleSelect(item);
    this.selectList.onCancel = () => this.done(undefined);

    const origHandleInput = this.searchInput.handleInput.bind(this.searchInput);
    this.searchInput.handleInput = (data: string) => {
      if (matchesKey(data, Key.escape)) {
        this.done(undefined);
        return;
      }
      if (matchesKey(data, Key.up) || matchesKey(data, Key.down) || matchesKey(data, Key.enter)) {
        this.selectList.handleInput(data);
        return;
      }
      origHandleInput(data);
      this.applyFilter();
    };
  }

  private handleSelect(item: SelectItem): void {
    if (this.customInput && item.value === CUSTOM_PICKER_SENTINEL) {
      this.activeInput = new InputSubmenu(
        this.label,
        this.customInput.initialValue ?? "",
        this.customInput.hint,
        this.theme,
        this.done,
      );
      return;
    }
    this.done(item.value);
  }

  private applyFilter(): void {
    const query = this.searchInput.getValue().trim();
    if (!query) {
      this.selectList = new SelectList(
        this.allItems,
        Math.max(1, Math.min(this.allItems.length, 15)),
        selectListTheme(this.theme),
      );
    } else {
      const filtered = fuzzyFilter(this.allItems, query, (item) => `${item.label} ${item.description || ""}`);
      if (this.customItem && !filtered.some((item) => item.value === CUSTOM_PICKER_SENTINEL)) {
        filtered.push(this.customItem);
      }
      this.selectList = new SelectList(filtered, Math.max(1, Math.min(filtered.length, 15)), selectListTheme(this.theme));
    }
    this.selectList.onSelect = (item) => this.handleSelect(item);
    this.selectList.onCancel = () => this.done(undefined);
  }

  render(width: number): string[] {
    if (this.activeInput) return this.activeInput.render(width);
    const t = this.theme;
    const lines: string[] = [];
    lines.push(truncateToWidth(`  ${t.fg("accent", t.bold(this.label))}`, width));
    lines.push("");
    const inputLines = this.searchInput.render(Math.max(10, width - 6));
    for (const line of inputLines) {
      lines.push(truncateToWidth(`  ${t.fg("dim", "🔍")} ${line}`, width));
    }
    lines.push("");
    const listLines = this.selectList.render(Math.max(10, width - 4));
    for (const line of listLines) {
      lines.push(truncateToWidth(`  ${line}`, width));
    }
    lines.push("");
    lines.push(...wrapFooterHints("↑↓ navigate · Enter select · Esc cancel · Type to filter", width, { style: (s) => styleKeyHints(t, s) }));
    return lines;
  }

  handleInput(data: string): void {
    if (this.activeInput) {
      this.activeInput.handleInput(data);
      return;
    }
    this.searchInput.handleInput(data);
  }

  invalidate(): void {
    this.activeInput?.invalidate();
  }
}

// ── Select submenu (enum values) ────────────────────────────────────

export class SelectSubmenu implements Component {
  private options: string[];
  private selectedIndex: number;
  private label: string;
  private done: (value?: string) => void;
  private theme: Theme;

  constructor(label: string, options: string[], currentValue: string, theme: Theme, done: (value?: string) => void) {
    this.label = label;
    this.options = options;
    this.selectedIndex = Math.max(0, options.indexOf(currentValue));
    this.done = done;
    this.theme = theme;
  }

  render(width: number): string[] {
    const t = this.theme;
    const lines: string[] = [];
    lines.push(truncateToWidth(`  ${t.fg("accent", t.bold(this.label))}`, width));
    lines.push("");

    for (let i = 0; i < this.options.length; i++) {
      const opt = this.options[i];
      const cursor = i === this.selectedIndex ? t.fg("accent", "❯") : " ";
      const label = t.fg(i === this.selectedIndex ? "accent" : "text", opt || "(empty)");
      lines.push(truncateToWidth(`  ${cursor} ${label}`, width));
    }

    lines.push("");
    lines.push(...wrapFooterHints("↑↓ navigate · Enter select · Esc cancel", width, { style: (s) => styleKeyHints(t, s) }));
    return lines;
  }

  handleInput(data: string): void {
    if (matchesKey(data, Key.escape)) {
      this.done(undefined);
      return;
    }
    if (matchesKey(data, Key.enter)) {
      this.done(this.options[this.selectedIndex]);
      return;
    }
    if (matchesKey(data, Key.up) && this.selectedIndex > 0) {
      this.selectedIndex--;
      return;
    }
    if (matchesKey(data, Key.down) && this.selectedIndex < this.options.length - 1) {
      this.selectedIndex++;
    }
  }

  invalidate(): void {}
}

// ── Agent overrides editor ──────────────────────────────────────────

export class AgentOverridesSubmenu implements Component {
  private overrides: AgentOverrides;
  private dirty: boolean;
  private agentNames: string[];
  private selectedIndex: number;
  private done: (value?: string) => void;
  private label: string;
  private theme: Theme;
  private mode: "list" | "edit-agent" | "edit-field" | "edit-picker";
  private editingAgent: string;
  private editFieldIndex: number; // 0=provider, 1=model, 2=thinking
  private editInput: Input;
  private pickerSubmenu: PickerSubmenu | null;
  private providerItems: SelectItem[];
  private modelItems: SelectItem[];
  private searchInput: Input;
  private filteredAgents: string[];

  constructor(
    label: string,
    currentOverrides: AgentOverrides,
    availableAgents: string[],
    theme: Theme,
    done: (value?: string) => void,
    providerItems: SelectItem[],
    modelItems: SelectItem[],
  ) {
    this.label = label;
    this.overrides = JSON.parse(JSON.stringify(currentOverrides || {}));
    this.dirty = false;
    this.agentNames = availableAgents;
    this.selectedIndex = 0;
    this.done = done;
    this.theme = theme;
    this.mode = "list";
    this.editingAgent = "";
    this.editFieldIndex = 0;
    this.editInput = new Input();
    this.pickerSubmenu = null;
    this.providerItems = providerItems;
    this.modelItems = modelItems;
    this.searchInput = new Input();
    this.filteredAgents = availableAgents;
  }

  render(width: number): string[] {
    const t = this.theme;
    const lines: string[] = [];
    lines.push(truncateToWidth(`  ${t.fg("accent", t.bold(this.label))}`, width));
    lines.push("");

    if (this.mode === "list") {
      // Search input
      const searchLines = this.searchInput.render(Math.max(10, width - 6));
      for (const sl of searchLines) {
        lines.push(truncateToWidth(`  ${t.fg("dim", "🔍")} ${sl}`, width));
      }
      lines.push("");

      for (let i = 0; i < this.filteredAgents.length; i++) {
        const agent = this.filteredAgents[i];
        const override = this.overrides[agent];
        const cursor = i === this.selectedIndex ? t.fg("accent", "❯") : " ";
        const name = i === this.selectedIndex ? t.fg("accent", agent) : t.fg("text", agent);
        let info = t.fg("dim", "(default)");
        if (override) {
          const parts: string[] = [];
          if (override.provider !== undefined) {
            parts.push(`provider: ${t.fg("success", String(override.provider ?? "parent"))}`);
          }
          if (override.model !== undefined) {
            parts.push(`model: ${t.fg("success", String(override.model ?? "parent"))}`);
          }
          if (override.thinking !== undefined) {
            parts.push(`thinking: ${t.fg("success", String(override.thinking ?? "inherit"))}`);
          }
          info = parts.join(t.fg("dim", ", ")) || t.fg("dim", "(default)");
        }
        lines.push(truncateToWidth(`  ${cursor} ${name}${t.fg("dim", ":")} ${info}`, width));
      }

      if (this.filteredAgents.length === 0) {
        lines.push(truncateToWidth(`  ${t.fg("dim", this.agentNames.length === 0 ? "(no agents found)" : "(no matches)")}`, width));
      }

      lines.push("");
      lines.push(...wrapFooterHints("Type to filter · ↑↓ navigate · Enter edit · d delete · Esc close", width, { style: (s) => styleKeyHints(t, s) }));

    } else if (this.mode === "edit-agent") {
      const agent = this.editingAgent;
      const override: AgentOverrideEntry = this.overrides[agent] || {};
      const providerVal = override.provider === null ? "null (use parent)" : override.provider || "(not set)";
      const modelVal = override.model === null ? "null (use parent)" : override.model || "(not set)";
      const thinkingVal = override.thinking === null ? "null (inherit parent)" : override.thinking || "(inherit)";

      lines.push(truncateToWidth(`  ${t.fg("text", "Agent:")} ${t.fg("accent", agent)}`, width));
      lines.push("");

      const fields = [
        { label: "Provider", value: providerVal },
        { label: "Model", value: modelVal },
        { label: "Thinking", value: thinkingVal },
      ];
      for (let i = 0; i < fields.length; i++) {
        const cursor = i === this.editFieldIndex ? t.fg("accent", "❯") : " ";
        const label = i === this.editFieldIndex ? t.fg("accent", fields[i].label) : t.fg("text", fields[i].label);
        const value = t.fg("muted", fields[i].value);
        lines.push(truncateToWidth(`  ${cursor} ${label}${t.fg("dim", ":")} ${value}`, width));
      }

      lines.push("");
      lines.push(...wrapFooterHints("↑↓ select field · Enter edit · d delete all · Esc back", width, { style: (s) => styleKeyHints(t, s) }));

    } else if (this.mode === "edit-picker" && this.pickerSubmenu) {
      return this.pickerSubmenu.render(width);

    } else {
      // edit-field mode
      const field = this.editFieldIndex === 0 ? "provider" : "model";
      lines.push(truncateToWidth(`  ${t.fg("text", `Set ${field} for:`)} ${t.fg("accent", this.editingAgent)}`, width));
      const fieldName = this.editFieldIndex === 0 ? "provider" : "model";
      lines.push(truncateToWidth(`  ${t.fg("dim", `Enter ${fieldName} (empty to clear, "null" to use parent)`)}`, width));
      lines.push("");
      const inputLines = this.editInput.render(Math.max(10, width - 4));
      for (const line of inputLines) {
        lines.push(truncateToWidth(`  ${line}`, width));
      }
      lines.push("");
      lines.push(...wrapFooterHints("Enter save · Esc cancel", width, { style: (s) => styleKeyHints(t, s) }));
    }

    return lines;
  }

  handleInput(data: string): void {
    if (this.mode === "edit-picker" && this.pickerSubmenu) {
      this.pickerSubmenu.handleInput(data);
      return;
    }

    if (this.mode === "edit-field") {
      if (matchesKey(data, Key.escape)) {
        this.mode = "edit-agent";
        return;
      }
      this.editInput.handleInput(data);
      return;
    }

    if (this.mode === "edit-agent") {
      if (matchesKey(data, Key.escape)) {
        this.mode = "list";
        return;
      }
      if (matchesKey(data, Key.up)) {
        this.editFieldIndex = Math.max(0, this.editFieldIndex - 1);
        return;
      }
      if (matchesKey(data, Key.down)) {
        this.editFieldIndex = Math.min(2, this.editFieldIndex + 1);
        return;
      }
      if (matchesKey(data, Key.enter)) {
        if (this.editFieldIndex === 2) {
          const currentThinking = this.overrides[this.editingAgent]?.thinking;
          const initialValue = currentThinking === null ? "null" : currentThinking ?? "";
          this.pickerSubmenu = new PickerSubmenu(
            `Select thinking for ${this.editingAgent}`,
            THINKING_PICKER_ITEMS,
            this.theme,
            (val?: string) => {
              if (val !== undefined) {
                this.applyOverride(this.editingAgent, "thinking", val);
              }
              this.pickerSubmenu = null;
              this.mode = "edit-agent";
            },
            initialValue,
          );
          this.mode = "edit-picker";
          return;
        }
        const field = this.editFieldIndex === 0 ? "provider" : "model";
        let items = this.editFieldIndex === 0 ? this.providerItems : this.modelItems;
        // When editing model, filter by agent's provider override if set
        if (this.editFieldIndex === 1) {
          const agentProvider = this.overrides[this.editingAgent]?.provider;
          if (agentProvider && typeof agentProvider === "string") {
            const filtered = this.modelItems.filter((m) => m.description === agentProvider);
            if (filtered.length > 0) items = filtered;
          }
        }
        if (items.length > 0) {
          // Use fuzzy picker for provider/model
          this.pickerSubmenu = new PickerSubmenu(
            `Select ${field} for ${this.editingAgent}`,
            items,
            this.theme,
            (val?: string) => {
              if (val !== undefined) {
                this.applyOverride(this.editingAgent, field, val);
              }
              this.pickerSubmenu = null;
              this.mode = "edit-agent";
            },
          );
          this.mode = "edit-picker";
        } else {
          // Fallback to text input if no items available
          const current = this.overrides[this.editingAgent]?.[field];
          this.editInput = new Input();
          this.editInput.setValue(current === null ? "null" : current ?? "");
          this.editInput.onSubmit = (val: string) => {
            this.applyOverride(this.editingAgent, field, val);
            this.mode = "edit-agent";
          };
          this.editInput.onEscape = () => { this.mode = "edit-agent"; };
          this.mode = "edit-field";
        }
        return;
      }
      if (data === "d") {
        if (this.editingAgent in this.overrides) {
          delete this.overrides[this.editingAgent];
          this.dirty = true;
        }
        this.mode = "list";
        return;
      }
      return;
    }

    // list mode
    if (matchesKey(data, Key.escape)) {
      if (this.searchInput.getValue()) {
        // Clear search first
        this.searchInput.setValue("");
        this.filteredAgents = this.agentNames;
        this.selectedIndex = 0;
      } else if (this.dirty) {
        // Save & close only when edits were actually made
        this.done(JSON.stringify(this.overrides));
      } else {
        this.done(undefined);
      }
      return;
    }
    if (matchesKey(data, Key.enter)) {
      const agent = this.filteredAgents[this.selectedIndex];
      if (agent) {
        this.editingAgent = agent;
        this.editFieldIndex = 0;
        this.mode = "edit-agent";
      }
      return;
    }
    if (matchesKey(data, Key.up)) {
      if (this.filteredAgents.length > 0) {
        this.selectedIndex = this.selectedIndex === 0 ? this.filteredAgents.length - 1 : this.selectedIndex - 1;
      }
      return;
    }
    if (matchesKey(data, Key.down)) {
      if (this.filteredAgents.length > 0) {
        this.selectedIndex = this.selectedIndex === this.filteredAgents.length - 1 ? 0 : this.selectedIndex + 1;
      }
      return;
    }
    if (data === "d") {
      const agent = this.filteredAgents[this.selectedIndex];
      if (agent && agent in this.overrides) {
        delete this.overrides[agent];
        this.dirty = true;
      }
      return;
    }
    // All other keys go to search input
    this.searchInput.handleInput(data);
    const query = this.searchInput.getValue().trim();
    if (!query) {
      this.filteredAgents = this.agentNames;
    } else {
      this.filteredAgents = this.agentNames.filter((name) =>
        name.toLowerCase().includes(query.toLowerCase()),
      );
    }
    this.selectedIndex = 0;
  }

  private applyOverride(agent: string, field: "provider" | "model" | "thinking", val: string): void {
    const trimmed = val.trim();
    this.dirty = true;
    if (!this.overrides[agent]) this.overrides[agent] = {};

    if (trimmed === "") {
      delete this.overrides[agent]![field];
      if (Object.keys(this.overrides[agent]!).length === 0) {
        delete this.overrides[agent];
      }
    } else if (trimmed === "null") {
      this.overrides[agent]![field] = null;
    } else if (field === "thinking") {
      if (isThinkingLevel(trimmed)) {
        this.overrides[agent]!.thinking = trimmed;
      }
    } else {
      this.overrides[agent]![field] = trimmed;
    }

    // Ensure provider/model consistency
    if (this.overrides[agent]) {
      if (field === "provider" && trimmed !== "" && trimmed !== "null") {
        // Provider changed to a real value — clear model to prevent stale cross-provider model
        this.overrides[agent]!.model = null;
      }
    }
  }

  invalidate(): void {}
}

// ── String list submenu (e.g. dangerous_command_allowlist) ──────────

/**
 * Edits a list of free-text patterns (one per entry). List mode navigates
 * with ↑↓, Enter edits (or adds via the trailing "add" row), `d` deletes;
 * Esc commits the current list (done receives JSON), edits cancel with Esc.
 */
export class StringListSubmenu implements Component {
  private entries: string[];
  private dirty: boolean;
  private key: string;
  private selectedIndex: number;
  private done: (value?: string) => void;
  private label: string;
  private theme: Theme;
  private mode: "list" | "edit";
  private editIndex: number; // -1 = adding a new entry
  private editInput: Input;

  constructor(label: string, currentEntries: string[], theme: Theme, done: (value?: string) => void, key = "unknown") {
    this.label = label;
    this.key = key;
    this.entries = [...currentEntries];
    this.dirty = false;
    this.selectedIndex = 0;
    this.done = done;
    this.theme = theme;
    this.mode = "list";
    this.editIndex = -1;
    this.editInput = new Input();
  }

  private get rowCount(): number {
    return this.entries.length + 1; // + "add" row
  }

  render(width: number): string[] {
    const t = this.theme;
    const lines: string[] = [];
    const isFolderList = this.key === "restricted_folders";
    const hintText = isFolderList
      ? "Folder paths (~ supported; symlink-resolved, boundary-safe)"
      : "Glob patterns: * any run, ? one char, \\ escapes a literal";
    const itemNoun = isFolderList ? "folder" : "pattern";
    lines.push(truncateToWidth(`  ${t.fg("accent", t.bold(this.label))}`, width));
    lines.push(truncateToWidth(`  ${t.fg("dim", hintText)}`, width));
    lines.push("");

    if (this.mode === "list") {
      for (let i = 0; i < this.entries.length; i++) {
        const cursor = i === this.selectedIndex ? t.fg("accent", "❯") : " ";
        const text = i === this.selectedIndex ? t.fg("accent", this.entries[i]) : t.fg("text", this.entries[i]);
        lines.push(truncateToWidth(`  ${cursor} ${text}`, width));
      }
      const addCursor = this.selectedIndex === this.entries.length ? t.fg("accent", "❯") : " ";
      const addLabel = `＋ add ${itemNoun}`;
      const addText = this.selectedIndex === this.entries.length ? t.fg("accent", addLabel) : t.fg("dim", addLabel);
      lines.push(truncateToWidth(`  ${addCursor} ${addText}`, width));
      lines.push("");
      lines.push(...wrapFooterHints("↑↓ navigate · Enter edit/add · d delete · Esc save & close", width, { style: (s) => styleKeyHints(t, s) }));
    } else {
      const verb = this.editIndex === -1 ? `Add ${itemNoun}` : `Edit ${itemNoun}`;
      lines.push(truncateToWidth(`  ${t.fg("text", verb)}`, width));
      lines.push("");
      const inputLines = this.editInput.render(Math.max(10, width - 4));
      for (const line of inputLines) {
        lines.push(truncateToWidth(`  ${line}`, width));
      }
      lines.push("");
      lines.push(...wrapFooterHints("Enter save · Esc cancel", width, { style: (s) => styleKeyHints(t, s) }));
    }

    return lines;
  }

  handleInput(data: string): void {
    if (this.mode === "edit") {
      if (matchesKey(data, Key.escape)) {
        this.mode = "list";
        return;
      }
      this.editInput.handleInput(data);
      return;
    }

    if (matchesKey(data, Key.escape)) {
      // No edits → no write (Qodo PR #950 R3: Esc must not resubmit a stale
      // or untouched list). Only a dirty editor commits.
      if (this.dirty) {
        stringListLog.debug("string_list_edited", this.key, this.entries.length);
        this.done(JSON.stringify(this.entries));
      } else {
        this.done(undefined);
      }
      return;
    }
    if (matchesKey(data, Key.up)) {
      this.selectedIndex = (this.selectedIndex - 1 + this.rowCount) % this.rowCount;
      return;
    }
    if (matchesKey(data, Key.down)) {
      this.selectedIndex = (this.selectedIndex + 1) % this.rowCount;
      return;
    }
    if (matchesKey(data, Key.enter)) {
      this.editIndex = this.selectedIndex < this.entries.length ? this.selectedIndex : -1;
      this.editInput = new Input();
      this.editInput.setValue(this.editIndex === -1 ? "" : this.entries[this.editIndex]);
      this.editInput.onSubmit = (val: string) => {
        const trimmed = val.trim();
        if (trimmed !== "") {
          if (this.editIndex === -1) this.entries.push(trimmed);
          else this.entries[this.editIndex] = trimmed;
          this.dirty = true;
        }
        this.mode = "list";
      };
      this.mode = "edit";
      return;
    }
    if (data === "d" && this.selectedIndex < this.entries.length) {
      this.entries.splice(this.selectedIndex, 1);
      this.dirty = true;
      if (this.selectedIndex >= this.rowCount) this.selectedIndex = Math.max(0, this.rowCount - 1);
    }
  }

  invalidate(): void {}
}

// ── Provider, then model ────────────────────────────────────────────

const MODEL_REF_HINT = "Enter provider/model-id (e.g. google/gemini-2.5-flash)";

export interface ModelRefPickerOptions {
  /** What the model is for, as in "Select provider for <label>". */
  label: string;
  providers: SelectItem[];
  /** Models with their provider as `description`. */
  models: SelectItem[];
  /** The configured `provider/model-id`, or "". */
  current: string;
  /** First entry of the list, for "no own model". Picking it returns "". */
  empty?: { label: string; description: string };
  theme: Theme;
  /** Gets the reference, "" for the empty entry, or undefined when cancelled. A typed reference is not checked. */
  done: (value?: string) => void;
}

/**
 * The one way to choose a `provider/model-id` in the TUI: pick the provider, then one of its
 * models. Any other reference can still be typed. Esc goes back one step.
 */
export class ModelRefPicker implements Component {
  private active!: InputSubmenu | PickerSubmenu;

  constructor(private readonly options: ModelRefPickerOptions) {
    this.pickProvider();
  }

  private pickProvider(): void {
    const { label, providers, current, empty, theme, done } = this.options;
    if (providers.length === 0) {
      this.active = new InputSubmenu(`Model for ${label}`, current, MODEL_REF_HINT, theme, done);
      return;
    }
    const configured = parseAdvisorModelSpec(current)?.provider;
    this.active = new PickerSubmenu(
      `Select provider for ${label}`,
      empty ? [{ value: "", ...empty }, ...providers] : providers,
      theme,
      (val) => {
        if (val && (val === configured || providers.some((p) => p.value === val))) this.pickModel(val);
        else done(val); // cancelled, no own model, or a full reference was typed
      },
      configured ?? current,
      {
        label: "(type provider/model-id…)",
        description: "Enter a model that is not in the list",
        hint: MODEL_REF_HINT,
        initialValue: current,
      },
    );
  }

  private pickModel(provider: string): void {
    const { models, current, theme, done } = this.options;
    const configured = parseAdvisorModelSpec(current);
    this.active = new PickerSubmenu(
      `Select ${provider} model`,
      models.filter((m) => m.description === provider),
      theme,
      (val) => {
        if (val === undefined) this.pickProvider();
        else done(`${provider}/${val}`);
      },
      configured?.provider === provider ? configured.model : "",
    );
  }

  render(width: number): string[] {
    return this.active.render(width);
  }

  handleInput(data: string): void {
    this.active.handleInput(data);
  }

  invalidate(): void {
    this.active.invalidate();
  }
}

// ── Model list submenu (backup_models) ──────────────────────────────

/**
 * Edits an ordered list of `provider/model-id` entries. Enter on an entry (or on the trailing
 * "add" row) opens the provider and model picker. `d` deletes, Esc commits the list (done receives
 * JSON).
 */
export class ModelListSubmenu implements Component {
  private entries: string[];
  private dirty = false;
  private selectedIndex = 0;
  private error = "";
  private active: ModelRefPicker | null = null;

  constructor(
    private readonly label: string,
    currentEntries: string[],
    private readonly providers: SelectItem[],
    private readonly models: SelectItem[],
    private readonly theme: Theme,
    private readonly done: (value?: string) => void,
  ) {
    this.entries = [...currentEntries];
  }

  render(width: number): string[] {
    if (this.active) return this.active.render(width);
    const t = this.theme;
    const row = (text: string, index: number, color: "text" | "dim"): string => {
      const selected = index === this.selectedIndex;
      return truncateToWidth(`  ${selected ? t.fg("accent", "❯") : " "} ${t.fg(selected ? "accent" : color, text)}`, width);
    };
    const lines: string[] = [
      truncateToWidth(`  ${t.fg("accent", t.bold(this.label))}`, width),
      truncateToWidth(`  ${t.fg("dim", "Tried in this order. Add as many as you need.")}`, width),
      "",
      ...this.entries.map((entry, i) => row(`${i + 1}. ${entry}`, i, "text")),
      row("＋ add model", this.entries.length, "dim"),
    ];
    if (this.error) lines.push("", truncateToWidth(`  ${t.fg("error", `⚠ ${this.error}`)}`, width));
    lines.push("", ...wrapFooterHints("↑↓ navigate · Enter change/add · d delete · Esc save & close", width, { style: (s) => styleKeyHints(t, s) }));
    return lines;
  }

  handleInput(data: string): void {
    if (this.active) {
      this.active.handleInput(data);
      return;
    }
    this.error = "";
    const rowCount = this.entries.length + 1;
    if (matchesKey(data, Key.escape)) {
      // Without edits nothing is written.
      this.done(this.dirty ? JSON.stringify(this.entries) : undefined);
    } else if (matchesKey(data, Key.up)) {
      this.selectedIndex = (this.selectedIndex - 1 + rowCount) % rowCount;
    } else if (matchesKey(data, Key.down)) {
      this.selectedIndex = (this.selectedIndex + 1) % rowCount;
    } else if (matchesKey(data, Key.enter)) {
      this.active = new ModelRefPicker({
        label: this.selectedIndex < this.entries.length ? `model ${this.selectedIndex + 1}` : "a new model",
        providers: this.providers,
        models: this.models,
        current: this.entries[this.selectedIndex] ?? "",
        theme: this.theme,
        done: (val) => this.commit(val),
      });
    } else if (data === "d" && this.selectedIndex < this.entries.length) {
      this.entries.splice(this.selectedIndex, 1);
      this.dirty = true;
    }
  }

  private commit(val: string | undefined): void {
    this.active = null;
    const typed = val?.trim() ?? "";
    if (!typed) return;
    const spec = parseAdvisorModelSpec(typed);
    if (!spec) {
      this.error = `"${typed}" is not a provider/model-id`;
      return;
    }
    const entry = `${spec.provider}/${spec.model}`;
    const existing = this.entries.indexOf(entry);
    if (existing === this.selectedIndex) return;
    if (existing >= 0) {
      this.error = `${entry} is already in the list`;
      return;
    }
    const adding = this.selectedIndex === this.entries.length;
    this.entries[this.selectedIndex] = entry;
    this.dirty = true;
    // Stay on the "add" row, so the next model is one Enter away.
    if (adding) this.selectedIndex = this.entries.length;
  }

  invalidate(): void {
    this.active?.invalidate();
  }
}
