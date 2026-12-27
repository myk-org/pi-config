/**
 * /cron fullscreen overlay for session and project tasks — list dashboard → task detail.
 */

import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
  cronDetailRows,
  cronStateLabel,
  filterCronTasksByScope,
  formatCronQuietBadge,
  formatCronSchedule,
  formatCronScheduleInput,
  formatLastRunLabel,
  formatNextRunLabel,
  isPersistedCronView,
  nextCronScopeFilter,
  parseCronScheduleInput,
  type CronPauseResult,
  type CronScheduleInputSpec,
  type CronScopeFilter,
  type CronScopeResult,
  type CronStatusTaskView,
} from "./cron-status-format.js";
import {
  bulkRemove,
  bulkResultMessage,
  DEFAULT_NOTICE_MS,
  InOverlayConfirmView,
  InOverlayFormView,
  matchesOverlayKey,
  OVERLAY_OPTS,
  OverlayListDashboard,
  OverlayScrollDetail,
  type OverlayListSpec,
  type OverlayNotify,
  type OverlaySelection,
  type OverlayStackComponent,
  type OverlayViewContext,
} from "./overlay-dashboard.js";
import { registryModelItems } from "./settings-tui-helpers.js";
import { ModelRefPicker } from "./settings-tui-submenus.js";
import { hasInteractiveTui } from "../shared/live-ctx.js";
import { createLogger } from "../shared/logger.js";
import type { FormFieldDef } from "../shared/tui-overlay-primitives.js";
import { detailRow, stateMark } from "../shared/tui-frame.js";

const log = createLogger("cron_status_ui");

export type {
  CronPauseResult,
  CronScheduleInputSpec,
  CronScopeFilter,
  CronScopeResult,
  CronStatusTaskView,
} from "./cron-status-format.js";
export {
  cronDetailRows,
  cronStateLabel,
  filterCronTasksByScope,
  formatCronQuietBadge,
  formatCronSchedule,
  formatCronScheduleInput,
  formatLastRunLabel,
  formatNextRunLabel,
  isPersistedCronView,
  nextCronScopeFilter,
  parseCronScheduleInput,
  resolveNextRunAt,
  toCronStatusTaskView,
} from "./cron-status-format.js";

export interface CronAddInput extends CronScheduleInputSpec {
  scope: "session" | "project";
  task: string;
  precheck?: string;
  description?: string;
  model?: string;
}

export interface CronEditInput extends CronScheduleInputSpec {
  description?: string;
  task?: string;
  precheck?: string;
  model?: string;
}

export interface CronStatusUiDeps {
  listTasks: () => CronStatusTaskView[];
  /** Remove by scope-qualified task id. Return true if removed. */
  removeTask: (id: string) => boolean;
  /** Pause/resume by scope-qualified task id. `ok` is false when the store write failed. */
  togglePaused: (id: string) => CronPauseResult;
  /** Add a new cron task from TUI dialog. */
  addTask?: (input: CronAddInput) => { ok: true; id: string } | { ok: false; error: string };
  /** Edit an existing cron task in place from TUI dialog. */
  editTask?: (id: string, patch: CronEditInput) => { ok: true; id: string } | { ok: false; error: string };
  /** Move a cron task between session and durable project storage. */
  setScope?: (id: string, scope: "session" | "project") => CronScopeResult;
  title?: string;
  emptyMessage?: string;
  borderTitle?: (tasks: readonly CronStatusTaskView[]) => string;
}

/**
 * `p` on a selection sets ONE state for the whole group: any active row means "pause them all",
 * otherwise "resume them all". A per-row toggle would leave a mixed group behind with no way to
 * tell from the notify what actually happened.
 */
function setGroupPaused(
  deps: CronStatusUiDeps,
  rows: readonly CronStatusTaskView[],
  notify: OverlayNotify,
): void {
  const pause = rows.some((row) => !row.paused);
  const failed: string[] = [];
  for (const row of rows) {
    // Already in the target state: no write, and no failure to report.
    if (!!row.paused === pause) continue;
    if (!deps.togglePaused(row.id).ok) failed.push(`#${row.taskId}`);
  }
  log.info("cron_overlay_bulk_pause", { selected: rows.length, pause, failed: failed.length });
  notify(
    bulkResultMessage(pause ? "paused" : "resumed", "cron", rows.length, failed),
    failed.length === 0 ? "info" : "warning",
  );
}

/**
 * `t` on a selection moves all selected rows to ONE scope: any session row means "persist all",
 * otherwise "move all to session".
 */
function setGroupScope(
  deps: CronStatusUiDeps,
  rows: readonly CronStatusTaskView[],
  notify: OverlayNotify,
): void {
  if (!deps.setScope) return;
  const targetScope: "session" | "project" = rows.some((row) => !isPersistedCronView(row))
    ? "project"
    : "session";
  const failed: string[] = [];
  for (const row of rows) {
    const alreadyTarget = (targetScope === "project") === isPersistedCronView(row);
    if (alreadyTarget) continue;
    const res = deps.setScope(row.id, targetScope);
    if (!res.ok) failed.push(`#${row.taskId}`);
  }
  log.info("cron_overlay_bulk_scope", { selected: rows.length, targetScope, failed: failed.length });
  notify(
    bulkResultMessage(targetScope === "project" ? "persisted" : "moved to session", "cron", rows.length, failed),
    failed.length === 0 ? "info" : "warning",
  );
}

const taskOrCommand = (val: unknown, values: Record<string, unknown>): string | undefined =>
  String(val ?? "").trim() || String(values.precheck ?? "").trim() ? undefined : "Enter a prompt or a command.";
/** The model field of both forms: the shared picker, with "no own model" as its first entry. */
function modelField(ctx: ExtensionCommandContext, value: string): FormFieldDef {
  return {
    key: "model",
    label: "Model",
    type: "text",
    value,
    placeholder: "default: your low_tier_models",
    hint: "Without low_tier_models: agent_provider/agent_model, then the session model",
    openPicker: (current, theme, done) =>
      new ModelRefPicker({
        label: "this cron",
        ...registryModelItems(ctx.modelRegistry),
        current,
        empty: { label: "(default)", description: "Your low_tier_models" },
        theme,
        done,
      }),
  };
}

const COMMAND_PLACEHOLDER = "Optional — runs first; without a prompt, its new output lines are the message";

function pushAddCronForm(
  ctx: ExtensionCommandContext,
  deps: CronStatusUiDeps,
  scopeFilter: CronScopeFilter,
  viewCtx: OverlayViewContext,
): void {
  const addTask = deps.addTask;
  if (!addTask) return;
  viewCtx.stack.push(
    (childCtx) =>
      new InOverlayFormView(childCtx.theme, {
        title: "New cron task",
        subtitle: "Explicit Save · Ctrl+S / s to save · Esc to discard",
        saveLabel: "Create Cron",
        fields: [
          {
            key: "task",
            label: "Prompt / Command",
            type: "text",
            value: "",
            placeholder: "e.g. Check open PRs for review comments",
            validate: taskOrCommand,
          },
          {
            key: "schedule",
            label: "Schedule",
            type: "text",
            value: "",
            required: true,
            placeholder: "e.g. 5m, 2h, 30s, or 09:30",
            validate: (val) => {
              const parsed = parseCronScheduleInput(String(val ?? ""));
              return parsed.ok ? undefined : parsed.error;
            },
          },
          {
            key: "description",
            label: "Description",
            type: "text",
            value: "",
            placeholder: "Optional — defaults to prompt text",
          },
          {
            key: "scope",
            label: "Scope",
            type: "select",
            value: scopeFilter === "persist" ? "project" : "session",
            options: [
              { value: "session", label: "session", description: "this session only" },
              { value: "project", label: "project", description: "persist across sessions" },
            ],
          },
          modelField(ctx, ""),
          {
            key: "precheck",
            label: "Command",
            type: "text",
            value: "",
            placeholder: COMMAND_PLACEHOLDER,
          },
        ],
        onSave: (values) => {
          const task = String(values.task ?? "").trim();
          const precheck = String(values.precheck ?? "").trim();
          const parsedSched = parseCronScheduleInput(String(values.schedule ?? ""));
          if (!parsedSched.ok) {
            childCtx.notify(parsedSched.error, "warning");
            return parsedSched.error;
          }
          const scope: "session" | "project" =
            String(values.scope ?? "session") === "project" ? "project" : "session";
          const res = addTask({
            scope,
            task,
            ...(precheck ? { precheck } : {}),
            description: String(values.description ?? "").trim() || undefined,
            model: String(values.model ?? "").trim() || undefined,
            ...parsedSched.schedule,
          });
          if (!res.ok) {
            const errorMessage = `Could not create cron: ${res.error}`;
            log.warn("cron_overlay_add_failed", { error: res.error });
            childCtx.notify(errorMessage, "warning");
            return errorMessage;
          }
          log.info("cron_overlay_added", { id: res.id, scope });
          childCtx.notify(`Created cron ${res.id}.`, "info");
          childCtx.pop();
        },
        onCancel: () => {
          log.debug("cron_overlay_add_cancelled");
          childCtx.pop();
        },
      }),
  );
}

function pushEditCronForm(
  ctx: ExtensionCommandContext,
  deps: CronStatusUiDeps,
  task: CronStatusTaskView,
  viewCtx: OverlayViewContext,
): void {
  const editTask = deps.editTask;
  if (!editTask) return;
  const currentSched = formatCronScheduleInput(task);
  const initialScope: "session" | "project" = isPersistedCronView(task) ? "project" : "session";
  let activeId = task.id;
  let baselineTask = task.task;
  let baselinePrecheck = task.precheck ?? "";
  let baselineDesc = task.description;
  let baselineSched = currentSched;
  let baselineModel = task.model ?? "";
  let baselineScope: "session" | "project" = initialScope;

  viewCtx.stack.push(
    (childCtx) =>
      new InOverlayFormView(childCtx.theme, {
        title: `Edit #${task.taskId}`,
        subtitle: "Explicit Save · Ctrl+S / s to save · Esc to discard",
        saveLabel: "Save Changes",
        fields: [
          {
            key: "task",
            label: "Prompt / Command",
            type: "text",
            value: task.task,
            placeholder: "Task prompt or /command",
            validate: taskOrCommand,
          },
          {
            key: "schedule",
            label: "Schedule",
            type: "text",
            value: currentSched,
            required: true,
            placeholder: "e.g. 5m, 2h, 30s, or 09:30",
            validate: (val) => {
              const parsed = parseCronScheduleInput(String(val ?? ""));
              return parsed.ok ? undefined : parsed.error;
            },
          },
          {
            key: "description",
            label: "Description",
            type: "text",
            value: task.description,
            placeholder: "Short description",
          },
          {
            key: "scope",
            label: "Scope",
            type: "select",
            value: initialScope,
            disabled: !deps.setScope,
            options: [
              { value: "session", label: "session", description: "this session only" },
              { value: "project", label: "project", description: "persist across sessions" },
            ],
          },
          modelField(ctx, task.model ?? ""),
          {
            key: "precheck",
            label: "Command",
            type: "text",
            value: task.precheck ?? "",
            placeholder: COMMAND_PLACEHOLDER,
          },
        ],
        onSave: (values) => {
          const nextTask = String(values.task ?? "").trim();
          const nextSchedRaw = String(values.schedule ?? "").trim();
          const parsedSched = parseCronScheduleInput(nextSchedRaw);
          if (!parsedSched.ok) {
            childCtx.notify(parsedSched.error, "warning");
            return parsedSched.error;
          }
          const nextPrecheck = String(values.precheck ?? "").trim();
          const nextDesc = String(values.description ?? "").trim();
          const nextModel = String(values.model ?? "").trim();
          const nextScope: "session" | "project" =
            String(values.scope ?? baselineScope) === "project" ? "project" : "session";

          const patch: CronEditInput = {};
          if (nextDesc !== baselineDesc) patch.description = nextDesc;
          if (nextTask !== baselineTask) patch.task = nextTask;
          if (nextPrecheck !== baselinePrecheck) patch.precheck = nextPrecheck;
          if (nextSchedRaw !== baselineSched) Object.assign(patch, parsedSched.schedule);
          if (nextModel !== baselineModel) patch.model = nextModel;
          const scopeChanged = Boolean(deps.setScope) && nextScope !== baselineScope;

          if (Object.keys(patch).length === 0 && !scopeChanged) {
            log.debug("cron_overlay_edit_unchanged", { id: activeId });
            childCtx.pop();
            return;
          }
          if (Object.keys(patch).length > 0) {
            const res = editTask(activeId, patch);
            if (!res.ok) {
              const errorMessage = `Could not update cron: ${res.error}`;
              log.warn("cron_overlay_edit_failed", { id: activeId, error: res.error });
              childCtx.notify(errorMessage, "warning");
              return errorMessage;
            }
            activeId = res.id;
            baselineTask = nextTask;
            baselinePrecheck = nextPrecheck;
            baselineDesc = nextDesc;
            baselineSched = nextSchedRaw;
            baselineModel = nextModel;
          }
          if (scopeChanged && deps.setScope) {
            const scopeRes = deps.setScope(activeId, nextScope);
            if (!scopeRes.ok) {
              const errorMessage = scopeRes.error
                ? `Could not update cron scope: ${scopeRes.error}`
                : `Could not move #${task.taskId} to ${nextScope === "project" ? "project" : "session"}.`;
              log.warn("cron_overlay_edit_scope_failed", {
                id: activeId,
                targetScope: nextScope,
                error: scopeRes.error,
              });
              childCtx.notify(errorMessage, "warning");
              return errorMessage;
            }
            activeId = scopeRes.id;
            baselineScope = nextScope;
          }
          log.info("cron_overlay_edited", { id: activeId, scope: baselineScope });
          childCtx.notify(`Updated cron ${activeId}.`, "info");
          childCtx.pop();
        },
        onCancel: () => {
          log.debug("cron_overlay_edit_cancelled", { id: activeId });
          childCtx.pop();
        },
      }),
  );
}

function pushDeleteSingleCronConfirm(
  deps: CronStatusUiDeps,
  task: CronStatusTaskView,
  viewCtx: OverlayViewContext,
  onRemoved?: () => void,
): void {
  viewCtx.stack.push(
    (childCtx) =>
      new InOverlayConfirmView(childCtx.theme, {
        title: `Delete cron #${task.taskId}`,
        message: [
          `Remove cron #${task.taskId} (${task.description})?`,
          `Schedule: ${formatCronSchedule(task)}`,
        ],
        destructive: true,
        confirmLabel: "Delete",
        cancelLabel: "Cancel",
        onConfirm: () => {
          let removed = false;
          let errorMsg: string | undefined;
          try {
            removed = deps.removeTask(task.id);
          } catch (err) {
            errorMsg = err instanceof Error ? err.message : String(err);
          }
          if (removed) {
            log.info("cron_overlay_removed", { id: task.id });
            childCtx.notify(`Removed cron #${task.taskId}.`, "info");
          } else {
            log.warn("cron_overlay_remove_failed", { id: task.id, error: errorMsg });
            childCtx.notify(
              errorMsg
                ? `Could not remove cron #${task.taskId}: ${errorMsg}`
                : `Could not remove cron #${task.taskId}.`,
              "warning",
            );
          }
          childCtx.pop();
          if (removed) onRemoved?.();
        },
        onCancel: () => {
          log.debug("cron_overlay_remove_cancelled", { id: task.id });
          childCtx.pop();
        },
      }),
  );
}

function createCronDetail(
  deps: CronStatusUiDeps,
  task: CronStatusTaskView,
  detailCtx: OverlayViewContext,
): OverlayStackComponent {
  const rowId = task.id;
  return new OverlayScrollDetail(
    detailCtx.tui,
    detailCtx.theme,
    {
      footerHints: "↑↓ scroll · x remove · Esc back",
      onX: () => {
        const current = deps.listTasks().find((x) => x.id === rowId);
        if (!current) return true;
        pushDeleteSingleCronConfirm(deps, current, detailCtx, () => detailCtx.pop());
        return false;
      },
      getHeader: (t) => {
        const current = deps.listTasks().find((x) => x.id === rowId);
        if (!current) return t.fg("error", "Task removed.");
        const session = current.sessionLabel
          ? t.fg("dim", ` · ${current.sessionLabel}`)
          : "";
        return (
          `${stateMark(t, current.paused ? "off" : "running")} ` +
          t.fg(
            "accent",
            t.bold(`#${current.taskId} · ${current.description}`),
          ) +
          t.fg("muted", ` · ${formatCronSchedule(current)}`) +
          session
        );
      },
      getBodyLines: (t) => {
        const current = deps.listTasks().find((x) => x.id === rowId);
        if (!current) {
          return [t.fg("error", "Task removed."), t.fg("dim", "Esc back")];
        }
        const lines = cronDetailRows(current).map(
          ([label, value]) => `${t.fg("muted", label.padEnd(9))}  ${value}`,
        );
        lines.push("", t.fg("muted", "Task"), current.task || "none: new lines of the command's output are sent to the session");
        return lines;
      },
    },
    () => detailCtx.pop(),
  );
}

/**
 * Open fullscreen cron list. Keeps list, detail, add/edit forms, and delete confirmations
 * inside a single `ctx.ui.custom` overlay session.
 */
export async function openCronStatusOverlay(
  ctx: ExtensionCommandContext,
  deps: CronStatusUiDeps,
): Promise<void> {
  if (!hasInteractiveTui(ctx)) return;
  let scopeFilter: CronScopeFilter = "all";
  const initialTasks = deps.listTasks();
  const allowEmpty = Boolean(deps.addTask) || initialTasks.length > 0;
  if (!allowEmpty) {
    ctx.ui.notify(deps.emptyMessage ?? "No scheduled tasks.", "info");
    return;
  }

  const selection: OverlaySelection<string> = { index: 0 };
  const forwardNotify: OverlayNotify = (msg, level = "info") => {
    try {
      ctx.ui?.notify?.(msg, level);
    } catch {}
  };

  const listSpec: OverlayListSpec<string, CronStatusTaskView> = {
    title: deps.title ?? "Cron tasks",
    summary: deps.borderTitle ?? ((tasks) => {
      const paused = tasks.filter((task) => task.paused).length;
      return `${tasks.length - paused} active${paused > 0 ? ` · ${paused} paused` : ""} · ${scopeFilter === "all" ? "all" : `only ${scopeFilter}`}`;
    }),
    emptyBody: () =>
      scopeFilter === "all"
        ? "No scheduled tasks yet. Press n to add one."
        : `No ${scopeFilter} cron tasks. Press f to switch scope or n to add.`,
    footerHints: (task) => [
      ...(task ? [`p ${task.paused ? "resume" : "pause"}`, "e edit", "t persist", "x delete", "Space select", "Enter details"] : []),
      "n new",
      "f scope",
      "Esc close",
    ].join(" · "),
    listItems: () => filterCronTasksByScope(deps.listTasks(), scopeFilter),
    rowParts: (task, theme) => {
      const now = Date.now();
      const quietBadge = formatCronQuietBadge(task);
      return {
        glyph: stateMark(theme, task.paused ? "off" : "running"),
        title: task.description,
        idLabel: theme.fg("dim", `#${task.taskId}`),
        rightParts: [
          task.sessionLabel ? theme.fg("dim", task.sessionLabel) : "",
          quietBadge ? theme.fg("dim", quietBadge) : "",
          theme.fg("muted", formatCronSchedule(task)),
          theme.fg("dim", formatLastRunLabel(task, now)),
          task.paused ? theme.fg("warning", cronStateLabel(task)) : theme.fg("muted", formatNextRunLabel(task, now)),
        ],
      };
    },
    rowTooltip: (task, theme) => ({
      title: task.description,
      lines: [
        ...cronDetailRows(task).map(([label, value]) => detailRow(theme, label, value)),
        ...(task.task ? ["", theme.fg("muted", "Prompt"), task.task] : []),
      ],
    }),
    onKey: (key, task, selected, notify, viewCtx) => {
      if (matchesOverlayKey(key, "f")) {
        scopeFilter = nextCronScopeFilter(scopeFilter);
        log.debug("cron_overlay_scope_filter", { scopeFilter });
        return "redraw";
      }
      if (matchesOverlayKey(key, "n")) {
        if (!deps.addTask || !viewCtx) return false;
        if (selected.length > 0) {
          notify("Add works without a selection — clear the selection (Esc) first.", "warning");
          return "redraw";
        }
        pushAddCronForm(ctx, deps, scopeFilter, viewCtx);
        return;
      }
      if (matchesOverlayKey(key, "e")) {
        if (!deps.editTask || !viewCtx) return false;
        if (selected.length > 0) {
          notify("Edit works on one cron — clear the selection (Esc) first.", "warning");
          return "redraw";
        }
        if (!task) return false;
        pushEditCronForm(ctx, deps, task, viewCtx);
        return;
      }
      if (matchesOverlayKey(key, "t")) {
        if (!deps.setScope) return false;
        if (selected.length > 0) {
          setGroupScope(deps, selected, notify);
          return "redraw";
        }
        if (!task) return false;
        const targetScope = isPersistedCronView(task) ? "session" : "project";
        const res = deps.setScope(task.id, targetScope);
        log.info("cron_overlay_toggle_scope", { id: task.id, targetScope, ok: res.ok });
        if (!res.ok) {
          notify(
            res.error || `Could not move #${task.taskId} to ${targetScope === "project" ? "persist" : "session"}.`,
            "warning",
          );
        } else {
          notify(
            `Moved #${task.taskId} to ${targetScope === "project" ? "persist" : "session"}.`,
            "info",
          );
        }
        return "redraw";
      }
      if (!matchesOverlayKey(key, "p")) return false;
      if (selected.length > 0) {
        setGroupPaused(deps, selected, notify);
        // Stays open: the rows must flip between `⏸ paused` and the active text in place.
        return "redraw";
      }
      if (!task) return false;
      const result = deps.togglePaused(task.id);
      log.debug("cron_overlay_pause_key", { id: task.id, paused: !!task.paused, ok: result.ok });
      // A failed write must not show a green state: the row would claim a pause the store never
      // accepted, and a follow-up `p` would then read the wrong starting state.
      if (!result.ok) notify(`Could not save the pause state of #${task.taskId}.`, "warning");
      // Stays open: the row must flip between `⏸ paused` and the active text in place.
      return "redraw";
    },
    onX: (task, _notify, viewCtx) => {
      if (!viewCtx) {
        deps.removeTask(task.id);
        return;
      }
      pushDeleteSingleCronConfirm(deps, task, viewCtx);
    },
    selectable: true,
    onXSelected: (rows, notify, viewCtx) => {
      const runBulkRemove = (targetNotify: OverlayNotify): void => {
        // Each removal is persisted on its own: a rejected id must be named, never counted, and a
        // throw on one row (store lock timeout) must not leave the rest of the selection behind.
        const { failed, errors } = bulkRemove(rows, (row) => deps.removeTask(row.id));
        const names = failed.map((row) => `#${row.taskId}`);
        log.info("cron_overlay_bulk_remove", { selected: rows.length, failed: names.length, errors });
        targetNotify(
          bulkResultMessage("removed", "cron", rows.length, names),
          names.length === 0 ? "info" : "warning",
        );
      };
      if (!viewCtx) {
        runBulkRemove(notify);
        return;
      }
      const preview = rows.slice(0, 6).map((r) => `  • #${r.taskId} — ${r.description}`);
      if (rows.length > 6) {
        preview.push(`  … and ${rows.length - 6} more`);
      }
      const countLabel = `${rows.length} cron${rows.length === 1 ? "" : "s"}`;
      viewCtx.stack.push(
        (childCtx) =>
          new InOverlayConfirmView(childCtx.theme, {
            title: `Delete ${countLabel}`,
            message: [`Remove ${countLabel}?`, "", ...preview],
            destructive: true,
            confirmLabel: "Delete",
            cancelLabel: "Cancel",
            onConfirm: () => {
              runBulkRemove(childCtx.notify);
              childCtx.clearSelection();
              childCtx.pop();
            },
            onCancel: () => {
              log.debug("cron_overlay_bulk_remove_cancelled", { selected: rows.length });
              childCtx.pop();
            },
          }),
      );
    },
  };

  log.debug("cron_overlay_open", { count: initialTasks.length, allowEmpty });
  await ctx.ui.custom<string | null>(
    (tui, theme, keybindings, done) =>
      new OverlayListDashboard(
        tui,
        theme,
        keybindings,
        listSpec,
        selection,
        done,
        [],
        allowEmpty,
        forwardNotify,
        DEFAULT_NOTICE_MS,
        (task, detailCtx) => createCronDetail(deps, task, detailCtx),
      ),
    OVERLAY_OPTS,
  );
}
