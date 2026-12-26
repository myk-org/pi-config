/**
 * Shared fullscreen overlay list → detail dashboard (pi-tui ui.custom + overlay).
 * Used by /async-status and /cron list.
 */

import type {
  ExtensionCommandContext,
  KeybindingsManager,
  Theme,
} from "@earendil-works/pi-coding-agent";
import type { Component, TUI, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import {
  isKeyRelease,
  Key,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { hasInteractiveTui } from "../shared/live-ctx.js";
import { createLogger } from "../shared/logger.js";
import {
  borderSegment,
  InOverlayChoiceView,
  InOverlayConfirmView,
  InOverlayFormView,
  InOverlayInputView,
  matchesOverlayKey,
  normalizeOverlayKey,
  padAnsi,
  wrapFooterHints,
  type FormFieldDef,
  type FormFieldType,
  type FormFieldValue,
  type FormSelectOption,
  type InOverlayChoiceOptions,
  type InOverlayConfirmOptions,
  type InOverlayFormOptions,
  type InOverlayInputOptions,
  type OverlayChoiceOption,
  type WrapFooterHintsOptions,
} from "../shared/tui-overlay-primitives.js";
import {
  dismissTooltip,
  showTooltip,
  togglePinnedTooltip,
  triggerRectFromMouseEvent,
  type TooltipContent,
} from "../shared/tui-tooltip.js";
import {
  bodyRowsFor,
  type FrameOptions,
  maxBodyRows,
  renderFrame,
  sideLines,
  splitFrameWidth,
} from "../shared/tui-frame.js";
import {
  enterAction,
  reconcileSelection,
  selectionIndexFor,
  type OverlayId,
  type OverlaySelection,
} from "./overlay-dashboard-utils.js";

const log = createLogger("overlay-dashboard");

export {
  borderSegment,
  InOverlayChoiceView,
  InOverlayConfirmView,
  InOverlayFormView,
  InOverlayInputView,
  matchesOverlayKey,
  normalizeOverlayKey,
  padAnsi,
  wrapFooterHints,
  type FormFieldDef,
  type FormFieldType,
  type FormFieldValue,
  type FormSelectOption,
  type InOverlayChoiceOptions,
  type InOverlayConfirmOptions,
  type InOverlayFormOptions,
  type InOverlayInputOptions,
  type OverlayChoiceOption,
  type WrapFooterHintsOptions,
};

export {
  bulkRemove,
  bulkResultMessage,
  enterAction,
  reconcileSelection,
  selectionIndexFor,
  type EnterAction,
  type OverlayId,
  type OverlaySelection,
} from "./overlay-dashboard-utils.js";

/** Footer hint shown when a list spec does not provide its own. */
export const DEFAULT_LIST_HINTS = "↑↓/jk select · Enter view · x kill · Esc close";
/** Appended to the default hints only for `selectable` specs. */
export const SELECT_HINT = "Space multi-select";
/** Default auto-clear duration for inline overlay feedback banners. */
export const DEFAULT_NOTICE_MS = 4000;

export type OverlayNoticeLevel = "info" | "warning" | "error";

export interface OverlayNotice {
  message: string;
  level: OverlayNoticeLevel;
}

export type OverlayNotify = (message: string, level?: OverlayNoticeLevel) => void;

export interface OverlayStackComponent extends Component {
  handleMouse?(event: TuiMouseEvent): TuiMouseEventResult | undefined;
  dispose?(): void;
  /** Optional terminal-row provider hook wired automatically when pushed onto a dashboard stack. */
  setRowsProvider?(getRows: () => number): void;
}

export interface OverlayViewStack {
  /** Push a child view onto the active overlay stack (renders on top, receives all input/mouse). Returns false if view/factory yielded nullish. */
  push(
    view:
      | OverlayStackComponent
      | null
      | undefined
      | ((ctx: OverlayViewContext) => OverlayStackComponent | null | undefined),
    options?: { onPop?: () => void },
  ): boolean;
  /** Pop the top child view (calling its dispose() and onPop()), refreshing the underlying view. */
  pop(): boolean;
  /** Pop all pushed child views back to the root list dashboard. */
  popToRoot(): void;
  /** Number of currently pushed child views (0 when the root list is active). */
  readonly depth: number;
  /** Invalidate and request an immediate re-render of the active overlay. */
  refresh(): void;
}

export interface OverlayViewContext {
  tui: TUI;
  theme: Theme;
  keybindings: KeybindingsManager;
  notify: OverlayNotify;
  stack: OverlayViewStack;
  /** Clear multi-selection rows (useful after confirming a destructive bulk action). */
  clearSelection: () => void;
  /** Idempotent callback that pops this specific view from the stack. */
  pop: () => void;
}

export const OVERLAY_OPTS = {
  overlay: true as const,
  overlayOptions: {
    anchor: "center" as const,
    width: "100%" as const,
    maxHeight: "100%" as const,
  },
};

export interface OverlayRowParts {
  /** Already themed status glyph (e.g. ■). */
  glyph: string;
  /** Plain title; dashboard applies accent/text. */
  title: string;
  /** Dim id label (already themed or plain). */
  idLabel: string;
  /** Already themed columns at the right. They line up when every row has the same number ("" for none). */
  rightParts: string[];
}

export interface OverlayListSpec<
  TId extends OverlayId,
  TItem extends { id: TId },
> {
  title: string;
  /** Optional inline suffix rendered beside the title (e.g. `[1] Roster  [2] Activity` tab bar). */
  headerSuffix?: (theme: Theme) => string;
  /** Short summary in the top border, e.g. "1 running · 4 total". */
  summary: (items: readonly TItem[]) => string;
  /** Only the keys that do something for the focused row. Defaults to DEFAULT_LIST_HINTS. */
  footerHints?: string | ((item: TItem | undefined) => string);
  /** Optional footer hints shown while multi-select has 1+ ticked rows. */
  selectedFooterHints?: string;
  listItems: () => TItem[];
  emptyBody?: string | (() => string);
  rowParts: (item: TItem, theme: Theme) => OverlayRowParts;
  /** The details of a row: the side panel on wide terminals, and a tooltip on hover or click. */
  rowTooltip?: (item: TItem, theme: Theme) => TooltipContent | null | undefined;
  /** Optional destructive/action key (x). */
  onX?: (item: TItem, notify: OverlayNotify, viewCtx?: OverlayViewContext) => void;
  /** Opt-in multi-select: Space toggles the focused row; `x` then acts on the whole selection. */
  selectable?: boolean;
  /** The dashboard owns no selection a caller can keep: a re-opened list would start empty and
   *  silently drop what the user ticked (coms: tick peers, inspect one, Esc back, `m` sent to the
   *  focused row only). The caller persists the ids it is given and passes them back as
   *  `initialSelectionIds`; nothing here knows what the rows mean. */
  onSelectionChange?: (ids: TId[]) => void;
  /** Called instead of onX while the multi-select set is non-empty. */
  onXSelected?: (items: TItem[], notify: OverlayNotify, viewCtx?: OverlayViewContext) => void;
  /** Optional bulk-action key (a) — destructive, so callers should confirm first. */
  onKillAll?: (notify: OverlayNotify, viewCtx?: OverlayViewContext) => void;
  /** Optional compose key (m): the caller needs the whole terminal for a text dialog, so the
   *  list closes and can be re-opened once the composed text is handled. Compose acts on the
   *  SELECTION, like `x`: every multi-selected row, or just the focused one when nothing is
   *  selected. Handling only the focused row silently dropped the rest (#1084).
   *
   *  `missingIds` names selected rows that are GONE by the time `m` is pressed (a peer left, a job
   *  finished). They are reported, never filtered away in silence: a send that reached less than
   *  the whole selection must say so. */
  onCompose?: (items: TItem[], missingIds: readonly TId[]) => void;
  /** Optional extra single-key actions (e.g. `n` add, `e` edit, `p` pause). "close" hands the
   *  terminal to the caller (a dialog), "redraw" refreshes the rows in place, "redraw-clear"
   *  refreshes and clears the multi-selection, false means the key was not handled and the
   *  built-in keys below still see it. `selected` is the Space-picked set (empty when nothing
   *  is selected), so an action that only makes sense on one row can refuse instead of silently
   *  acting on the focused one. Callers may also push a child view via `viewCtx?.stack.push(...)`
   *  to stay inside the active overlay with zero exit/reopen flicker. */
  onKey?: (
    key: string,
    item: TItem | undefined,
    selected: readonly TItem[],
    notify: OverlayNotify,
    viewCtx?: OverlayViewContext,
  ) => "close" | "redraw" | "redraw-clear" | false | void;
  /** Enter hands the item back to the caller instead of opening a detail pane: a caller that
   *  navigates a level deeper opens its own overlay and re-opens this list when that one closes,
   *  which is what makes Esc walk back one level at a time. */
  onSelect?: (item: TItem, viewCtx?: OverlayViewContext) => void;
}

export interface OverlayDetailSpec {
  footerHints: string;
  /** Stick scroll to bottom as body grows (live logs). */
  followTail?: boolean;
  getHeader: (theme: Theme) => string;
  getBodyLines: (theme: Theme, width?: number) => string[];
  emptyBody?: string;
  /** Return true to close after action. */
  onX?: () => boolean | void;
  /** Optional single-key actions in detail view (e.g. c/d/p/r).
   *  "close" closes the detail pane, "redraw" invalidates and re-renders, false/void ignores. */
  onKey?: (key: string) => "close" | "redraw" | false | void;
  tickMs?: number;
  pollMs?: number;
  /** Return true when content changed (triggers re-render). */
  onPoll?: () => boolean | void;
  /** Called once when the detail pane closes or disposes (clean up watchers/resources). */
  onDispose?: () => void;
}

/** Join left + right columns with gap, truncated to width. */
export function splitRow(left: string, right: string, width: number): string {
  const rightWidth = visibleWidth(right);
  const leftMax = Math.max(0, width - rightWidth - 2);
  const leftTruncated = truncateToWidth(left, leftMax);
  const gap = Math.max(2, width - visibleWidth(leftTruncated) - rightWidth);
  return truncateToWidth(leftTruncated + " ".repeat(gap) + right, width);
}

interface OverlayViewStackEntry {
  component: OverlayStackComponent;
  onPop?: () => void;
}

export class OverlayListDashboard<
  TId extends OverlayId,
  TItem extends { id: TId },
> implements Component {
  private closed = false;
  private ticker: ReturnType<typeof setInterval>;
  private cachedWidth: number | undefined;
  private cachedLines: string[] | undefined;
  /** Multi-selected ids — seeded by the caller, reported back on every change. */
  private readonly multi: Set<TId>;
  /** Inline feedback banner visible inside fullscreen overlays. */
  private notice: OverlayNotice | undefined;
  private bodyRows = 0;
  private noticeTimer: ReturnType<typeof setTimeout> | undefined;
  /** Maps overlay-local row `y` -> rendered item for mouse hover/click tooltips. */
  private renderedRowItems = new Map<number, TItem>();
  /** In-overlay child views stacked on top of the root list (zero exit/reopen). */
  private readonly viewStackEntries: OverlayViewStackEntry[] = [];

  /** Controller for pushing/popping child views within this active overlay session. */
  readonly viewStack: OverlayViewStack;

  constructor(
    private tui: TUI,
    private theme: Theme,
    private keybindings: KeybindingsManager,
    private spec: OverlayListSpec<TId, TItem>,
    private selection: OverlaySelection<TId>,
    private done: (value: TId | null) => void,
    initialMulti: readonly TId[] = [],
    /** The caller deliberately allows an empty list (a filter that can match nothing), so an
     *  action that empties the rows keeps the filter/create keys reachable instead of closing. */
    private readonly keepOpenWhenEmpty = false,
    private readonly onNotify?: OverlayNotify,
    private readonly noticeTimeoutMs: number = DEFAULT_NOTICE_MS,
    private readonly onEnterPush?: (
      item: TItem,
      viewCtx: OverlayViewContext,
    ) => OverlayStackComponent | null | undefined,
  ) {
    this.multi = new Set(initialMulti);
    const self = this;
    this.viewStack = {
      push: (view, opts) => this.pushView(view, opts),
      pop: () => this.popView(),
      popToRoot: () => this.popToRoot(),
      get depth(): number {
        return self.viewStackEntries.length;
      },
      refresh: () => {
        this.invalidate();
        this.tui.requestRender(true);
      },
    };
    this.ticker = setInterval(() => {
      if (this.viewStackEntries.length === 0) {
        this.invalidate();
        this.tui.requestRender();
      }
    }, 1000);
  }

  /** Number of child views currently stacked above the root list dashboard. */
  get viewDepth(): number {
    return this.viewStackEntries.length;
  }

  private clearMultiSelection(): void {
    if (this.multi.size > 0) {
      this.multi.clear();
      this.spec.onSelectionChange?.([]);
    }
  }

  private pruneVanishedSelection(): void {
    if (this.multi.size === 0) return;
    const visible = new Set(this.items().map((item) => item.id));
    let pruned = false;
    for (const id of [...this.multi]) {
      if (!visible.has(id)) {
        this.multi.delete(id);
        pruned = true;
      }
    }
    if (pruned) this.spec.onSelectionChange?.([...this.multi]);
  }

  private makeViewContext(popSelf?: () => void): OverlayViewContext {
    return {
      tui: this.tui,
      theme: this.theme,
      keybindings: this.keybindings,
      notify: this.emitNotice,
      stack: this.viewStack,
      clearSelection: () => this.clearMultiSelection(),
      pop: popSelf ?? (() => { this.popView(); }),
    };
  }

  private removeStackEntry(entry: OverlayViewStackEntry): boolean {
    const idx = this.viewStackEntries.lastIndexOf(entry);
    if (idx < 0) return false;
    this.viewStackEntries.splice(idx, 1);
    try {
      entry.component.dispose?.();
    } catch (err) {
      log.warn("overlay_stack_dispose_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    try {
      entry.onPop?.();
    } catch (err) {
      log.warn("overlay_stack_on_pop_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (!this.closed) {
      if (this.viewStackEntries.length === 0) {
        this.pruneVanishedSelection();
      }
      this.invalidate();
      this.tui.requestRender(true);
    }
    log.debug("overlay_view_popped", { depth: this.viewStackEntries.length });
    return true;
  }

  /** Push a child component onto the active overlay stack without closing `ctx.ui.custom`. */
  pushView(
    view:
      | OverlayStackComponent
      | null
      | undefined
      | ((ctx: OverlayViewContext) => OverlayStackComponent | null | undefined),
    options?: { onPop?: () => void },
  ): boolean {
    if (this.closed) return false;
    const entry: OverlayViewStackEntry = {
      component: null as unknown as OverlayStackComponent,
      onPop: options?.onPop,
    };
    const popThis = (): void => {
      this.removeStackEntry(entry);
    };
    const resolved = typeof view === "function" ? view(this.makeViewContext(popThis)) : view;
    if (!resolved) return false;
    dismissTooltip();
    resolved.setRowsProvider?.(() => this.tui.terminal.rows || 30);
    entry.component = resolved;
    this.viewStackEntries.push(entry);
    log.debug("overlay_view_pushed", { depth: this.viewStackEntries.length });
    this.invalidate();
    this.tui.requestRender(true);
    return true;
  }

  /** Pop the top child view and refresh the underlying view seamlessly. */
  popView(): boolean {
    if (this.viewStackEntries.length === 0) return false;
    const top = this.viewStackEntries[this.viewStackEntries.length - 1];
    return this.removeStackEntry(top);
  }

  /** Pop all stacked child views back to the root list dashboard. */
  popToRoot(): void {
    while (this.viewStackEntries.length > 0) {
      this.popView();
    }
  }

  /** Show an inline status/warning banner inside the fullscreen overlay. */
  setNotice(message: string, level: OverlayNoticeLevel = "info"): void {
    if (this.closed) return;
    if (this.noticeTimer) {
      clearTimeout(this.noticeTimer);
      this.noticeTimer = undefined;
    }
    this.notice = { message, level };
    log.debug("list_notice_set", { level, chars: message.length });
    if (this.noticeTimeoutMs > 0) {
      this.noticeTimer = setTimeout(() => {
        this.noticeTimer = undefined;
        if (this.closed || !this.notice) return;
        this.notice = undefined;
        this.invalidate();
        this.tui.requestRender(true);
      }, this.noticeTimeoutMs);
      this.noticeTimer.unref?.();
    }
    this.invalidate();
    this.tui.requestRender(true);
  }

  clearNotice(): void {
    if (this.noticeTimer) {
      clearTimeout(this.noticeTimer);
      this.noticeTimer = undefined;
    }
    if (this.notice) {
      this.notice = undefined;
      this.invalidate();
    }
  }

  private readonly emitNotice: OverlayNotify = (message, level = "info") => {
    this.setNotice(message, level);
    this.onNotify?.(message, level);
  };

  private items(): TItem[] {
    return this.spec.listItems();
  }

  /** The rows Space picked, in list order; ids whose row is gone are dropped. */
  private selectedItems(items: readonly TItem[] = this.items()): TItem[] {
    if (this.multi.size === 0) return [];
    return items.filter((item) => this.multi.has(item.id));
  }

  private cleanup(): boolean {
    if (this.closed) return false;
    this.closed = true;
    clearInterval(this.ticker);
    if (this.noticeTimer) {
      clearTimeout(this.noticeTimer);
      this.noticeTimer = undefined;
    }
    while (this.viewStackEntries.length > 0) {
      const entry = this.viewStackEntries.pop()!;
      try {
        entry.component.dispose?.();
      } catch (err) {
        log.debug("overlay_stack_cleanup_dispose_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    dismissTooltip();
    return true;
  }

  private close(result: TId | null): void {
    if (this.cleanup()) this.done(result);
  }

  dispose(): void {
    this.cleanup();
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.closed) return undefined;
    if (this.viewStackEntries.length > 0) {
      const top = this.viewStackEntries[this.viewStackEntries.length - 1];
      return top.component.handleMouse?.(event);
    }
    if (!this.spec.rowTooltip) return undefined;
    const insideContentX = event.x >= 1 && event.x < Math.max(1, event.width - 1);
    const item = insideContentX ? this.renderedRowItems.get(event.y) : undefined;
    const triggerWidth = Math.max(1, event.width - 2);
    const originX = event.screenX - event.x;
    const originY = event.screenY - event.y;

    if (event.type === "move") {
      if (!item) {
        dismissTooltip({ onlyUnpinned: true });
        return undefined;
      }
      let content: TooltipContent | null | undefined;
      try {
        content = this.spec.rowTooltip(item, this.theme);
      } catch (err) {
        log.warn("overlay_row_tooltip_failed", {
          title: this.spec.title,
          error: err instanceof Error ? err.message : String(err),
        });
        return undefined;
      }
      if (!content) {
        dismissTooltip({ onlyUnpinned: true });
        return undefined;
      }
      const shown = showTooltip({
        triggerId: `overlay:${this.spec.title}:${String(item.id)}`,
        content,
        anchor: {
          screenX: event.screenX,
          screenY: event.screenY,
          triggerRect: triggerRectFromMouseEvent(event, {
            x: originX + 1,
            y: originY + event.y,
            width: triggerWidth,
            height: 1,
          }),
        },
        tui: this.tui,
        theme: this.theme,
      });
      return shown ? { handled: true, render: false } : undefined;
    }

    if (event.type === "click" && event.button === "left" && item) {
      let content: TooltipContent | null | undefined;
      try {
        content = this.spec.rowTooltip(item, this.theme);
      } catch (err) {
        log.warn("overlay_row_tooltip_failed", {
          title: this.spec.title,
          error: err instanceof Error ? err.message : String(err),
        });
        return undefined;
      }
      if (!content) return undefined;
      togglePinnedTooltip({
        triggerId: `overlay:${this.spec.title}:${String(item.id)}`,
        content,
        anchor: {
          screenX: event.screenX,
          screenY: event.screenY,
          triggerRect: triggerRectFromMouseEvent(event, {
            x: originX + 1,
            y: originY + event.y,
            width: triggerWidth,
            height: 1,
          }),
        },
        tui: this.tui,
        theme: this.theme,
      });
      return { handled: true };
    }

    return undefined;
  }

  handleInput(data: string): void {
    if (isKeyRelease(data)) return;
    if (this.viewStackEntries.length > 0) {
      const top = this.viewStackEntries[this.viewStackEntries.length - 1];
      top.component.handleInput?.(data);
      if (!this.closed) {
        this.invalidate();
        this.tui.requestRender(true);
      }
      return;
    }
    dismissTooltip();
    const items = this.items();
    reconcileSelection(this.selection, items);
    const selected = this.selectedItems(items);

    if (matchesKey(data, Key.escape) && selected.length > 0) {
      this.multi.clear();
      this.spec.onSelectionChange?.([]);
      this.clearNotice();
      log.debug("list_multi_select_clear", { reason: "escape", count: selected.length });
      this.invalidate();
      this.tui.requestRender(true);
      return;
    }
    if (
      this.keybindings.matches(data, "tui.select.cancel") ||
      matchesKey(data, Key.escape) ||
      matchesKey(data, Key.ctrl("c"))
    ) {
      this.close(null);
      return;
    }
    if (
      this.keybindings.matches(data, "tui.select.confirm") ||
      matchesKey(data, Key.enter)
    ) {
      const item = items[this.selection.index];
      if (item) {
        if (this.onEnterPush && this.pushView((viewCtx) => this.onEnterPush!(item, viewCtx))) {
          return;
        }
        this.close(item.id);
      }
      return;
    }
    if (
      this.keybindings.matches(data, "tui.select.up") ||
      matchesKey(data, Key.up) ||
      matchesOverlayKey(data, "k")
    ) {
      const hadNotice = !!this.notice;
      this.clearNotice();
      if (items.length > 0) {
        this.selection.index =
          (this.selection.index - 1 + items.length) % items.length;
        this.selection.id = items[this.selection.index]?.id;
        this.invalidate();
        this.tui.requestRender(true);
      } else if (hadNotice) {
        this.tui.requestRender(true);
      }
      return;
    }
    if (
      this.keybindings.matches(data, "tui.select.down") ||
      matchesKey(data, Key.down) ||
      matchesOverlayKey(data, "j")
    ) {
      const hadNotice = !!this.notice;
      this.clearNotice();
      if (items.length > 0) {
        this.selection.index = (this.selection.index + 1) % items.length;
        this.selection.id = items[this.selection.index]?.id;
        this.invalidate();
        this.tui.requestRender(true);
      } else if (hadNotice) {
        this.tui.requestRender(true);
      }
      return;
    }
    const normalizedKey = normalizeOverlayKey(data);
    const prevNotice = this.notice;
    const action = this.spec.onKey?.(
      normalizedKey,
      items[this.selection.index],
      selected,
      this.emitNotice,
      this.makeViewContext(),
    );
    if (action === "close") {
      log.debug("list_key_action", { key: normalizedKey, outcome: "close" });
      this.close(null);
      return;
    }
    if (action === "redraw" || action === "redraw-clear") {
      if (this.notice === prevNotice) this.clearNotice();
      if (action === "redraw-clear") {
        this.clearMultiSelection();
      } else {
        this.pruneVanishedSelection();
      }
      log.debug("list_key_action", { key: normalizedKey, outcome: action });
      this.invalidate();
      this.tui.requestRender(true);
      return;
    }
    if (this.viewStackEntries.length > 0) {
      // onKey pushed a child view onto the stack — stop before built-in list keys see this press.
      return;
    }
    if (this.spec.selectable && matchesOverlayKey(data, Key.space)) {
      this.clearNotice();
      const focused = items[this.selection.index];
      if (focused) {
        if (this.multi.has(focused.id)) this.multi.delete(focused.id);
        else this.multi.add(focused.id);
        log.debug("list_multi_select_toggle", { id: focused.id, size: this.multi.size });
        this.spec.onSelectionChange?.([...this.multi]);
        this.invalidate();
        this.tui.requestRender(true);
      }
      return;
    }
    if (
      (matchesOverlayKey(data, "a") || matchesOverlayKey(data, "A") || matchesOverlayKey(data, "X")) &&
      this.spec.onKillAll
    ) {
      log.debug("list_kill_all_key", { key: normalizedKey, selected: this.multi.size });
      this.clearNotice();
      this.spec.onKillAll(this.emitNotice, this.makeViewContext());
      if (this.viewStackEntries.length === 0) {
        // Cleared for the same reason the x path clears it: killing marks jobs failed, so the
        // stale ids would survive and a following `x` would act on them (or on nothing) instead
        // of on the newly focused running row.
        this.clearMultiSelection();
      }
      this.invalidate();
      this.tui.requestRender(true);
      return;
    }
    if (matchesOverlayKey(data, "m") && this.spec.onCompose) {
      // Same target set `x` uses: the multi-selection when there is one, else the focused row.
      const wanted = this.multi.size > 0
        ? [...this.multi]
        : [items[this.selection.index]?.id].filter((id): id is TId => id !== undefined);
      // Row order for what survived, the ids for what did not — a vanished peer is reported, not
      // dropped: an empty `targets` still reaches the caller instead of `m` doing nothing.
      const targets = items.filter((item) => wanted.includes(item.id));
      const missingIds = wanted.filter((id) => !items.some((item) => item.id === id));
      log.debug("list_compose_key", { rows: targets.length, missing: missingIds.length, multi: this.multi.size > 0 });
      this.spec.onCompose(targets, missingIds);
      this.close(null);
      return;
    }
    if (matchesOverlayKey(data, "x")) {
      this.clearNotice();
      if (selected.length > 0) {
        log.debug("list_multi_x", { count: selected.length });
        this.spec.onXSelected?.(selected, this.emitNotice, this.makeViewContext());
        if (this.viewStackEntries.length === 0) {
          // Cleared unconditionally when acting synchronously: killed jobs disappear, and stale ids would leak.
          this.clearMultiSelection();
          if (this.items().length === 0 && !this.keepOpenWhenEmpty) {
            this.close(null);
            return;
          }
        }
        this.invalidate();
        this.tui.requestRender(true);
        return;
      }
      if (this.multi.size > 0) {
        this.clearMultiSelection();
      }
      const item = items[this.selection.index];
      if (item) {
        this.spec.onX?.(item, this.emitNotice, this.makeViewContext());
        if (this.viewStackEntries.length === 0 && this.items().length === 0 && !this.keepOpenWhenEmpty) {
          this.close(null);
          return;
        }
        this.invalidate();
        this.tui.requestRender(true);
      }
    }
  }

  render(width: number): string[] {
    if (this.viewStackEntries.length > 0) {
      const top = this.viewStackEntries[this.viewStackEntries.length - 1];
      return [...top.component.render(width)];
    }
    if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;

    const theme = this.theme;
    const items = this.items();
    reconcileSelection(this.selection, items);
    const selectedCount = this.selectedItems(items).length;
    log.debug("list_render", { items: items.length, focused: this.selection.index, multi: selectedCount });

    const { main, side } = splitFrameWidth(width, this.spec.rowTooltip !== undefined && items.length > 0);
    const summary = this.spec.summary(items);
    const frame: FrameOptions = {
      title: theme.fg("accent", theme.bold(this.spec.title)) +
        (this.spec.headerSuffix ? `  ${this.spec.headerSuffix(theme)}` : ""),
      summary: selectedCount > 0 ? `${selectedCount} selected · ${summary}` : summary,
      hints: this.footerText(selectedCount, items[this.selection.index]),
      sideWidth: side,
      ...(this.notice ? { notice: this.noticeLine(this.notice) } : {}),
    };
    const maxRows = maxBodyRows(theme, width, this.tui.terminal.rows || 30, frame);
    const details = side > 0 ? this.detailsOf(items[this.selection.index], side, maxRows) : [];
    const bodyRows = bodyRowsFor(Math.max(items.length, details.length), maxRows, this.bodyRows);
    this.bodyRows = bodyRows;
    const lines = renderFrame(theme, width, this.renderRows(items, main, bodyRows, 1), details, bodyRows, frame);

    this.cachedLines = lines;
    this.cachedWidth = width;
    return lines;
  }

  private noticeLine(notice: OverlayNotice): string {
    if (notice.level === "error") return this.theme.fg("error", `✖ ${notice.message}`);
    if (notice.level === "warning") return this.theme.fg("warning", `⚠ ${notice.message}`);
    return this.theme.fg("accent", `ℹ ${notice.message}`);
  }

  private detailsOf(item: TItem | undefined, width: number, maxRows: number): string[] {
    if (!item) return [];
    try {
      const content = this.spec.rowTooltip?.(item, this.theme);
      return content ? sideLines(this.theme, content.title ?? "", content.lines, width, maxRows) : [];
    } catch (err) {
      log.warn("overlay_row_details_failed", { title: this.spec.title, error: String(err) });
      return [];
    }
  }

  /** Spec hints, falling back to the shared defaults (+ toggle hint when selectable). The bulk
   *  keys named are only the ones this spec really wires, so a list that has `x` but no `X` does
   *  not advertise a selection action that goes nowhere. */
  private footerText(selectedCount: number, item: TItem | undefined): string {
    const base = this.baseFooterText(selectedCount, item);
    if (selectedCount === 0) return base;
    const withEscClear = /\bEsc close\b/.test(base)
      ? base.replace(/\bEsc close\b/, "Esc clear")
      : /\bEsc clear\b/.test(base)
        ? base
        : `${base} · Esc clear`;
    return withEscClear;
  }

  private baseFooterText(selectedCount: number, item: TItem | undefined): string {
    if (selectedCount > 0 && this.spec.selectedFooterHints) return this.spec.selectedFooterHints;
    if (typeof this.spec.footerHints === "function") return this.spec.footerHints(item);
    if (this.spec.footerHints) return this.spec.footerHints;
    if (!this.spec.selectable) return DEFAULT_LIST_HINTS;
    const bulk = [...(this.spec.onXSelected ? ["x"] : []), ...(this.spec.onKillAll ? ["X"] : [])];
    log.debug("list_footer_hints", { source: "default", selectable: true, bulk: bulk.length });
    return bulk.length === 0
      ? `${DEFAULT_LIST_HINTS} · ${SELECT_HINT}`
      : `${DEFAULT_LIST_HINTS} · ${SELECT_HINT} · ${bulk.join("/")} on selection`;
  }

  private renderRows(
    items: ReadonlyArray<TItem>,
    width: number,
    height: number,
    bodyStartY = 2,
  ): string[] {
    const theme = this.theme;
    const out: string[] = [];
    this.renderedRowItems.clear();

    log.debug("list_render_rows", { items: items.length, height, multi: this.multi.size });
    if (items.length === 0 && this.spec.emptyBody) {
      const emptyText = typeof this.spec.emptyBody === "function" ? this.spec.emptyBody() : this.spec.emptyBody;
      return ["", theme.fg("dim", `   ${emptyText}`)];
    }

    let start = 0;
    if (items.length > height) {
      start = Math.min(
        Math.max(0, this.selection.index - Math.floor(height / 2)),
        items.length - height,
      );
    }
    const visible = items.slice(start, start + height);
    const rows = visible.map((item) => this.spec.rowParts(item, theme));
    const columns = rows[0]?.rightParts.length ?? 0;
    const isTable = rows.every((row) => row.rightParts.length === columns);
    const widths = Array.from({ length: isTable ? columns : 0 }, (_, column) =>
      Math.max(...rows.map((row) => visibleWidth(row.rightParts[column]!))));
    // One long value, such as a path, must not push the names of all rows away.
    const longestName = Math.max(0, ...rows.map((row) => visibleWidth(row.title) + visibleWidth(row.idLabel) + 8));
    const room = width - Math.min(longestName, 30, Math.floor(width / 2)) - 2;
    const taken = widths.reduce((sum, w) => sum + (w > 0 ? w + 2 : 0), 0);
    if (taken > room) {
      const widest = widths.indexOf(Math.max(...widths));
      widths[widest] = Math.max(Math.min(widths[widest]!, 24), widths[widest]! - (taken - room));
    }

    for (let i = 0; i < visible.length; i++) {
      const item = visible[i];
      const index = start + i;
      const isSelected = index === this.selection.index;
      const parts = rows[i]!;
      const marker = isSelected ? theme.fg("accent", "❯") : " ";
      const title = isSelected
        ? theme.fg("accent", parts.title)
        : theme.fg("text", parts.title);
      const picked = this.spec.selectable
        ? this.multi.has(item.id) ? theme.fg("accent", "✓") : " "
        : "";
      const left = `${picked} ${marker} ${parts.glyph} ${title} ${parts.idLabel}`;
      const cells = isTable
        ? parts.rightParts.map((part, column) => padAnsi(truncateToWidth(part, widths[column]!), widths[column]!)).filter((_, column) => widths[column]! > 0)
        : parts.rightParts;
      const right = `${cells.join("  ")} `;
      out.push(splitRow(left, right, width));
      this.renderedRowItems.set(bodyStartY + i, item);
    }

    if (start > 0) {
      out[0] = truncateToWidth(theme.fg("dim", `   ... ${start} more`), width);
      this.renderedRowItems.delete(bodyStartY);
    }
    if (start + height < items.length) {
      out[out.length - 1] = truncateToWidth(
        theme.fg("dim", `   ... ${items.length - start - height} more`),
        width,
      );
      this.renderedRowItems.delete(bodyStartY + out.length - 1);
    }
    return out;
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
    const top = this.viewStackEntries[this.viewStackEntries.length - 1];
    top?.component?.invalidate();
  }
}

export class OverlayScrollDetail implements Component {
  private scrollOffset = 0;
  private maxScroll = 0;
  private following: boolean;
  private closed = false;
  private cachedWidth: number | undefined;
  private cachedLines: string[] | undefined;
  private bodyRows = 0;
  private wrappedWidth: number | undefined;
  private wrappedBodyRef: string[] | undefined;
  private wrappedBodyLen = 0;
  private wrappedLastLine: string | undefined;
  private wrappedLastLineStart = 0;
  private lastLineDirty = false;
  private cachedWrapped: string[] = [];
  private ticker: ReturnType<typeof setInterval>;
  private poller: ReturnType<typeof setInterval> | undefined;

  constructor(
    private tui: TUI,
    private theme: Theme,
    private spec: OverlayDetailSpec,
    private done: (value: null) => void,
  ) {
    this.following = !!spec.followTail;
    // Tick always invalidates — headers may show live clocks / durations.
    this.ticker = setInterval(() => {
      this.invalidate();
      this.tui.requestRender();
    }, spec.tickMs ?? 1000);
    if (spec.onPoll) {
      this.poller = setInterval(() => {
        this.pollNow();
      }, spec.pollMs ?? 500);
      this.pollNow();
    }
  }

  /** Run `onPoll` immediately (e.g. from an `fs.watch` notification) and re-render if changed. */
  pollNow(): void {
    if (this.closed || !this.spec.onPoll) return;
    if (this.spec.onPoll()) {
      this.lastLineDirty = true;
      this.invalidate();
      this.tui.requestRender();
    }
  }

  private cleanup(): boolean {
    if (this.closed) return false;
    this.closed = true;
    clearInterval(this.ticker);
    if (this.poller) clearInterval(this.poller);
    try {
      this.spec.onDispose?.();
    } catch (e: any) {
      log.debug("detail_on_dispose_failed", { error: e?.message || String(e) });
    }
    return true;
  }

  private close(): void {
    if (this.cleanup()) this.done(null);
  }

  dispose(): void {
    this.cleanup();
  }

  handleInput(data: string): void {
    if (isKeyRelease(data)) return;
    if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
      this.close();
      return;
    }
    if (matchesOverlayKey(data, "x") && this.spec.onX) {
      if (this.spec.onX()) this.close();
      else {
        this.invalidate();
        this.tui.requestRender();
      }
      return;
    }
    if (matchesKey(data, Key.up) || matchesOverlayKey(data, "k")) {
      if (this.scrollOffset > 0) {
        this.scrollOffset--;
        this.following = false;
        this.invalidate();
        this.tui.requestRender();
      }
      return;
    }
    if (matchesKey(data, Key.down) || matchesOverlayKey(data, "j")) {
      if (this.scrollOffset < this.maxScroll) {
        this.scrollOffset++;
        this.invalidate();
        this.tui.requestRender();
      }
      if (this.scrollOffset >= this.maxScroll) this.following = true;
      return;
    }
    if (matchesKey(data, Key.pageUp)) {
      this.scrollOffset = Math.max(0, this.scrollOffset - 10);
      this.following = false;
      this.invalidate();
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, Key.pageDown)) {
      this.scrollOffset = Math.min(this.maxScroll, this.scrollOffset + 10);
      if (this.scrollOffset >= this.maxScroll) this.following = true;
      this.invalidate();
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, Key.home)) {
      this.scrollOffset = 0;
      this.following = false;
      this.invalidate();
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, Key.end)) {
      this.scrollOffset = this.maxScroll;
      this.following = true;
      this.invalidate();
      this.tui.requestRender();
      return;
    }
    if (this.spec.onKey) {
      const res = this.spec.onKey(normalizeOverlayKey(data));
      if (res === "close") {
        this.close();
      } else if (res === "redraw") {
        this.invalidate();
        this.tui.requestRender();
      }
    }
  }

  render(width: number): string[] {
    if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;

    const theme = this.theme;
    const textWidth = Math.max(10, width - 4);
    const body = this.spec.getBodyLines(theme, textWidth);
    const wrapWidth = textWidth;
    if (
      this.wrappedWidth !== width ||
      this.wrappedBodyRef !== body ||
      body.length < this.wrappedBodyLen
    ) {
      this.wrappedWidth = width;
      this.wrappedBodyRef = body;
      this.wrappedBodyLen = 0;
      this.wrappedLastLine = undefined;
      this.wrappedLastLineStart = 0;
      this.lastLineDirty = false;
      this.cachedWrapped = [];
    } else if (this.lastLineDirty && this.wrappedBodyLen > 0) {
      this.lastLineDirty = false;
      const prevIdx = this.wrappedBodyLen - 1;
      if (body[prevIdx] !== this.wrappedLastLine) {
        this.cachedWrapped.length = this.wrappedLastLineStart;
        this.wrappedBodyLen = prevIdx;
        this.wrappedLastLine = undefined;
      }
    }
    if (body.length > this.wrappedBodyLen) {
      for (let i = this.wrappedBodyLen; i < body.length; i++) {
        const line = body[i];
        if (i === body.length - 1) {
          this.wrappedLastLineStart = this.cachedWrapped.length;
          this.wrappedLastLine = line;
        }
        for (const wl of wrapTextWithAnsi(line, wrapWidth)) {
          this.cachedWrapped.push(truncateToWidth(wl, textWidth));
        }
      }
      this.wrappedBodyLen = body.length;
    }
    const wrapped = this.cachedWrapped.length > 0
      ? this.cachedWrapped
      : [theme.fg("dim", this.spec.emptyBody ?? "(empty)")];

    const frame: FrameOptions = { title: this.spec.getHeader(theme), hints: this.spec.footerHints };
    const maxRows = maxBodyRows(theme, width, this.tui.terminal.rows || 30, frame);
    const viewHeight = bodyRowsFor(wrapped.length, maxRows, this.bodyRows);
    this.bodyRows = viewHeight;
    this.maxScroll = Math.max(0, wrapped.length - viewHeight);
    if (this.following && this.spec.followTail) {
      this.scrollOffset = this.maxScroll;
    }
    if (this.scrollOffset > this.maxScroll) this.scrollOffset = this.maxScroll;

    const visible = wrapped.slice(this.scrollOffset, this.scrollOffset + viewHeight).map((line) => ` ${line}`);
    if (this.maxScroll > 0) {
      frame.position = `${this.scrollOffset + 1}–${this.scrollOffset + viewHeight} of ${wrapped.length}`;
    }
    this.cachedLines = renderFrame(theme, width, visible, [], viewHeight, frame);
    this.cachedWidth = width;
    return this.cachedLines;
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
  }
}

/**
 * Loop: list overlay → detail overlay until list closed / empty.
 */
export async function openListDetailOverlay<
  TId extends OverlayId,
  TItem extends { id: TId },
>(
  ctx: ExtensionCommandContext,
  options: {
    emptyMessage: string;
    /** Keep filter/create keys available when a caller deliberately supplies an empty list. */
    allowEmpty?: boolean;
    listSpec: OverlayListSpec<TId, TItem>;
    /** Re-open the list focused on this row (a caller returning from a deeper level). An id that
     *  is no longer there falls back to the first row. */
    initialSelectionId?: TId;
    /** Re-open the list with these rows still ticked. The caller keeps them across re-opens
     *  (`listSpec.onSelectionChange` gives it the new set); ids that no longer exist are simply
     *  never matched. */
    initialSelectionIds?: readonly TId[];
    /** Optional inline banner shown immediately when the list first opens (e.g. outcome of a
     *  dialog-backed bulk action). Cleared after the first open so detail round-trips do not replay it. */
    initialNotice?: OverlayNotice;
    /** Opt-in: push `createDetail` onto the dashboard's in-overlay view-stack inside the SAME
     *  `ctx.ui.custom` session instead of exiting and re-opening on every Enter/Esc. */
    pushDetailInPlace?: boolean;
    /** Omitted by a list whose Enter navigates deeper (`listSpec.onSelect`). */
    createDetail?: (
      item: TItem,
      tui: TUI,
      theme: Theme,
      done: (value: null) => void,
    ) => OverlayStackComponent;
  },
): Promise<void> {
  if (!hasInteractiveTui(ctx)) return;

  // Seeded from the caller's row so Esc returns to where the user was, not to row 0.
  const selection: OverlaySelection<TId> = {
    index: selectionIndexFor(options.listSpec.listItems(), options.initialSelectionId),
    ...(options.initialSelectionId !== undefined ? { id: options.initialSelectionId } : {}),
  };

  // Preserve multi-selection across Enter → detail → Esc by default for all selectable lists.
  let multiIds: TId[] = [...(options.initialSelectionIds ?? [])];
  const listSpec: OverlayListSpec<TId, TItem> = {
    ...options.listSpec,
    onSelectionChange: (ids) => {
      multiIds = [...ids];
      options.listSpec.onSelectionChange?.(ids);
    },
  };
  const forwardNotify: OverlayNotify = (msg, level = "info") => {
    try {
      ctx.ui?.notify?.(msg, level);
    } catch {}
  };
  let pendingNotice = options.initialNotice;
  const inPlaceDetail =
    options.pushDetailInPlace === true &&
    enterAction({ onSelect: options.listSpec.onSelect, createDetail: options.createDetail }) === "detail" &&
    typeof options.createDetail === "function";

  while (true) {
    const items = options.listSpec.listItems();
    if (items.length === 0 && !options.allowEmpty) {
      ctx.ui.notify(options.emptyMessage, "info");
      return;
    }

    log.debug("overlay_list_open", { count: items.length, allowEmpty: !!options.allowEmpty, multi: multiIds.length });
    const picked = await ctx.ui.custom<TId | null>(
      (tui, theme, keybindings, done) => {
        const dash = new OverlayListDashboard(
          tui,
          theme,
          keybindings,
          listSpec,
          selection,
          done,
          multiIds,
          options.allowEmpty === true,
          forwardNotify,
          DEFAULT_NOTICE_MS,
          inPlaceDetail
            ? (item, viewCtx) =>
                options.createDetail!(item, viewCtx.tui, viewCtx.theme, () => viewCtx.pop())
            : undefined,
        );
        if (pendingNotice) {
          dash.setNotice(pendingNotice.message, pendingNotice.level);
          pendingNotice = undefined;
        }
        return dash;
      },
      OVERLAY_OPTS,
    );

    if (picked === null || picked === undefined) return;

    const item = options.listSpec.listItems().find((i) => i.id === picked);
    if (!item) continue;

    // A list whose Enter goes a level deeper returns to its caller, which opens the next level
    // and comes back here on Esc — that is the whole back-navigation contract.
    const action = enterAction({ onSelect: options.listSpec.onSelect, createDetail: options.createDetail });
    if (action === "navigate") {
      options.listSpec.onSelect?.(item);
      return;
    }
    const createDetail = options.createDetail;
    if (action === "none" || !createDetail) return;

    await ctx.ui.custom<null>(
      (tui, theme, _kb, done) =>
        createDetail(item, tui, theme, done),
      OVERLAY_OPTS,
    );

    if (multiIds.length > 0) {
      const remaining = new Set(options.listSpec.listItems().map((i) => i.id));
      const pruned = multiIds.filter((id) => remaining.has(id));
      if (pruned.length !== multiIds.length) {
        multiIds = pruned;
        options.listSpec.onSelectionChange?.([...multiIds]);
      }
    }
  }
}
