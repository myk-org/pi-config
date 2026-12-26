/**
 * tasks-ui.ts — /tasks fullscreen list → detail overlay.
 *
 * Single `ctx.ui.custom` session hosting `OverlayListDashboard` + in-overlay stacked views
 * (`OverlayScrollDetail`, `InOverlayFormView`, `InOverlayInputView`), so j/k, Enter, x, Esc,
 * add, edit, and completion-note flows stay inside one overlay with zero exit/reopen flicker.
 */
import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	DEFAULT_NOTICE_MS,
	InOverlayFormView,
	InOverlayInputView,
	OVERLAY_OPTS,
	OverlayListDashboard,
	OverlayScrollDetail,
	bulkRemove,
	bulkResultMessage,
	matchesOverlayKey,
	type OverlayNotice,
	type OverlayNotify,
	type OverlayViewContext,
} from "../orchestrator/overlay-dashboard.js";
import type { Task } from "./types.js";
import {
	bulkTaskCompletionPrompt,
	openTaskBlockers,
	planTaskCompose,
	planTaskCompletion,
	selectTaskRows,
	taskCompletionPrompt,
	taskComposePrompt,
	taskDetailRows,
	tasksOverlayIntent,
	type TasksUiDeps,
} from "./tasks-view.js";
import { hasInteractiveTui } from "../shared/live-ctx.js";
import { createLogger } from "../shared/logger.js";
import { detailRow, type RowState, stateMark, stateWord } from "../shared/tui-frame.js";
import type { TooltipContent } from "../shared/tui-tooltip.js";

const log = createLogger("pitasks");

/** The state of a task in words, e.g. "waits for #2". */
function taskState(task: Task, lookup: (id: string) => Task | undefined): { state: RowState; word: string } {
	if (task.status === "completed") return { state: "done", word: "done" };
	if (task.status === "in_progress") return { state: "running", word: "in progress" };
	const blockers = openTaskBlockers(task, lookup);
	if (blockers.length === 0) return { state: "waiting", word: "ready" };
	return { state: "off", word: `waits for ${blockers.map((id) => `#${id}`).join(", ")}` };
}

function taskStateText(task: Task, lookup: (id: string) => Task | undefined, theme?: Theme): string {
	const { state, word } = taskState(task, lookup);
	return theme ? stateWord(theme, state, word) : word;
}

/** Build a full hover preview tooltip for a `/tasks` row (subject, description, blockers, owner, completionNote). */
export function buildTaskRowTooltip(
	task: Task,
	lookup: (id: string) => Task | undefined,
	theme?: Theme,
): TooltipContent {
	const lines = [
		detailRow(theme, "Status", taskStateText(task, lookup, theme)),
		detailRow(theme, "For", task.assignee === "user" ? "you" : `the agent${task.owner ? ` (${task.owner})` : ""}`),
	];
	const openBlockers = openTaskBlockers(task, lookup);
	if (openBlockers.length > 0) {
		lines.push(detailRow(theme, "Waits for", openBlockers.map((id) => `#${id} ${lookup(id)?.subject ?? ""}`.trim()).join(", ")));
	}
	if (task.blocks.length > 0) lines.push(detailRow(theme, "Needed by", task.blocks.map((id) => `#${id}`).join(", ")));
	const description = task.description?.trim() ?? "";
	if (description && description !== task.subject) lines.push("", description);
	const note = task.completionNote?.trim() ?? "";
	if (note) lines.push("", detailRow(theme, "Outcome", note));

	return {
		title: task.subject,
		lines,
		maxLines: 14,
	};
}

function detailHeader(task: Task, theme: Theme, taskById: Map<string, Task>): string {
	const { state } = taskState(task, (id) => taskById.get(id));
	return `${stateMark(theme, state)} ${theme.fg("accent", theme.bold(task.subject))} ${theme.fg("dim", `#${task.id}`)}`;
}

/** Only the keys that do something for this task. */
function taskHints(task: Task | undefined, mineOnly: boolean, taskById: Map<string, Task>): string {
	const status = task?.status;
	const canStart = task && status === "pending" && openTaskBlockers(task, (id) => taskById.get(id)).length === 0;
	return [
		...(canStart ? ["s start"] : []),
		...(status && status !== "completed" ? ["d done"] : []),
		...(status && status !== "pending" ? ["u reopen"] : []),
		...(task ? ["e edit", "x delete", "Space select", "Enter details"] : []),
		"n new",
		mineOnly ? "f show all" : "f only mine",
		"Esc close",
	].join(" · ");
}
const TASKS_SELECTED_HINTS = "Space toggle · s start · d done · u reopen · x delete · Esc clear";

/** Complete a multi-selected batch of tasks (shared by immediate LLM-only and post-note user flows). */
function applyBulkTaskCompletion(
	deps: TasksUiDeps,
	selected: readonly Task[],
	note?: string,
): { notice: OverlayNotice; clearSelection: boolean } {
	const open = selected.filter((t) => t.status !== "completed");
	const skipped = selected.length - open.length;
	if (open.length === 0) {
		log.debug("tasks_overlay_bulk_complete_unchanged", { selected: selected.length });
		return {
			notice: {
				message:
					selected.length === 1
						? `Task #${selected[0].id} is already completed.`
						: `All ${selected.length} selected tasks are already completed.`,
				level: "info",
			},
			clearSelection: false,
		};
	}
	const batchNotice = typeof deps.notifyUserCompleted === "function";
	const { failed, errors } = bulkRemove(open, (t) =>
		deps.completeTask(t.id, {
			by: "user",
			...(t.assignee === "user" && note ? { note } : {}),
			...(batchNotice ? { silent: true } : {}),
		}),
	);
	const failedIds = new Set(failed.map((t) => t.id));
	const completedUserTasks = open
		.filter((t) => t.assignee === "user" && !failedIds.has(t.id))
		.map((t) => ({ id: t.id, subject: t.subject }));
	let noticeFailed = false;
	if (batchNotice && completedUserTasks.length > 0) {
		try {
			noticeFailed = !deps.notifyUserCompleted!(completedUserTasks, note);
		} catch (err) {
			noticeFailed = true;
			log.error("tasks_overlay_bulk_notice_threw", {
				count: completedUserTasks.length,
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}
	const names = failed.map((t) => `#${t.id}`);
	log.info("tasks_overlay_bulk_complete", {
		selected: selected.length,
		open: open.length,
		skipped,
		failed: names.length,
		noticeFailed,
		errors,
	});
	const base = bulkResultMessage("completed", "task", open.length, names);
	const withSkipped = skipped > 0 ? `${base} (${skipped} already completed)` : base;
	const message = noticeFailed
		? `${withSkipped} — owner notice failed to submit; read via TaskGet`
		: withSkipped;
	return {
		notice: { message, level: names.length === 0 && !noticeFailed ? "info" : "warning" },
		clearSelection: true,
	};
}

function bulkStartTasks(deps: TasksUiDeps, selected: readonly Task[], notify: OverlayNotify): void {
	if (!deps.startTask) return;
	const targets = selected.filter((t) => t.status !== "in_progress");
	if (targets.length === 0) {
		log.debug("tasks_overlay_bulk_start_unchanged", { selected: selected.length });
		notify("Selected tasks are already in progress.", "info");
		return;
	}
	const failed: string[] = [];
	for (const t of targets) {
		try {
			const outcome = deps.startTask(t.id);
			if (outcome !== "applied" && outcome !== "unchanged") failed.push(`#${t.id}`);
		} catch (err) {
			log.error("tasks_overlay_bulk_start_threw", { taskId: t.id, error: err instanceof Error ? err.message : String(err) });
			failed.push(`#${t.id}`);
		}
	}
	log.info("tasks_overlay_bulk_start", { selected: selected.length, targets: targets.length, failed: failed.length });
	notify(
		bulkResultMessage("started", "task", targets.length, failed),
		failed.length === 0 ? "info" : "warning",
	);
}

/** Reopen selected non-pending tasks back to `pending` in place; isolates per-task errors. */
function applyBulkTaskReopen(
	deps: TasksUiDeps,
	selected: readonly Task[],
): { notice: OverlayNotice; clearSelection: boolean } {
	if (!deps.reopenTask) {
		return { notice: { message: "Reopen is not available.", level: "warning" }, clearSelection: false };
	}
	const targets = selected.filter((t) => t.status !== "pending");
	const skipped = selected.length - targets.length;
	if (targets.length === 0) {
		log.debug("tasks_overlay_bulk_reopen_unchanged", { selected: selected.length });
		return {
			notice: {
				message:
					selected.length === 1
						? `Task #${selected[0].id} is already pending.`
						: `All ${selected.length} selected tasks are already pending.`,
				level: "info",
			},
			clearSelection: false,
		};
	}
	const failed: string[] = [];
	let reopened = 0;
	let runtimeSkipped = skipped;
	for (const t of targets) {
		try {
			const outcome = deps.reopenTask(t.id);
			if (outcome === "applied") reopened++;
			else if (outcome === "unchanged") runtimeSkipped++;
			else failed.push(`#${t.id}`);
		} catch (err) {
			log.error("tasks_overlay_bulk_reopen_threw", {
				taskId: t.id,
				error: err instanceof Error ? err.message : String(err),
			});
			failed.push(`#${t.id}`);
		}
	}
	log.info("tasks_overlay_bulk_reopen", {
		selected: selected.length,
		targets: targets.length,
		reopened,
		skipped: runtimeSkipped,
		failed: failed.length,
	});
	if (reopened === 0 && failed.length === 0) {
		return {
			notice: {
				message:
					selected.length === 1
						? `Task #${selected[0].id} is already pending.`
						: `All ${selected.length} selected tasks are already pending.`,
				level: "info",
			},
			clearSelection: false,
		};
	}
	const attempted = reopened + failed.length;
	const base = bulkResultMessage("reopened", "task", attempted, failed);
	const message = runtimeSkipped > 0 ? `${base} (${runtimeSkipped} already pending)` : base;
	return {
		notice: { message, level: failed.length === 0 ? "info" : "warning" },
		clearSelection: reopened > 0,
	};
}

/** Open the task list overlay in a single `ctx.ui.custom` session. `mine` starts the
 *  overlay on the owner's rows only; `f` toggles the same filter in place (#1090). */
export async function openTasksOverlay(
	ctx: ExtensionCommandContext,
	deps: TasksUiDeps,
	opts: { mine?: boolean } = {},
): Promise<void> {
	if (!hasInteractiveTui(ctx)) return;
	const initialTasks = deps.listTasks();
	if (log.isDebugEnabled()) log.debug("tasks_overlay_open", { tasks: initialTasks.length, mine: !!opts.mine });
	let mineOnly = opts.mine ?? false;
	let taskById = new Map<string, Task>();
	const selection: { index: number; id?: string } = { index: 0 };
	const forwardNotify: OverlayNotify = (msg, level = "info") => {
		try {
			ctx.ui?.notify?.(msg, level);
		} catch {}
	};

	const pushAddForm = (
		stack: OverlayViewContext["stack"],
		onCancelOverride?: () => void,
	): void => {
		stack.push((childCtx) =>
			new InOverlayFormView(childCtx.theme, {
				title: "New task",
				subtitle: "Explicit Save · Ctrl+S / s to save · Esc to discard",
				saveLabel: "Create Task",
				fields: [
					{
						key: "subject",
						label: "Subject",
						type: "text",
						value: "",
						required: true,
						placeholder: "one line: the task subject",
						validate: (val) => (String(val ?? "").trim() ? undefined : "Subject cannot be empty"),
					},
					{
						key: "assignee",
						label: "Assignee",
						type: "select",
						value: mineOnly ? "user" : "llm",
						options: [
							{ value: "llm", label: "llm", description: "agent task" },
							{ value: "user", label: "you", description: "assigned to you" },
						],
					},
				],
				onSave: (values) => {
					const subject = String(values.subject ?? "").trim();
					if (!subject) {
						log.debug("tasks_overlay_compose_skipped", { reason: "blank" });
						childCtx.pop();
						return;
					}
					const assignee = values.assignee === "user" ? "user" : "llm";
					const createdId = deps.createTask(subject, assignee);
					log.info("tasks_overlay_created", { taskId: createdId, assignee });
					childCtx.notify(`Created task #${createdId}.`, "info");
					childCtx.pop();
				},
				onCancel: () => {
					log.debug("tasks_overlay_compose_skipped", { reason: "cancelled" });
					if (onCancelOverride) onCancelOverride();
					else childCtx.pop();
				},
			}),
		);
	};

	const createDetail = (task: Task, viewCtx: OverlayViewContext): OverlayScrollDetail => {
		const taskId = task.id;
		const snapshot = () => {
			const byId = new Map(deps.listTasks().map((t) => [t.id, t]));
			return { live: byId.get(taskId), byId };
		};
		return new OverlayScrollDetail(
			viewCtx.tui,
			viewCtx.theme,
			{
				footerHints: "↑↓ scroll · x delete · Esc back",
				onX: () => deps.deleteTask(taskId),
				getHeader: (t) => {
					const { live, byId } = snapshot();
					if (!live) return t.fg("error", "Task deleted.");
					return detailHeader(live, t, byId);
				},
				getBodyLines: (t) => {
					const { live, byId } = snapshot();
					if (!live) {
						return [t.fg("error", "Task deleted."), t.fg("dim", "Esc back")];
					}
					return taskDetailRows(live, (id) => byId.get(id)).map(
						([label, value]) => `${t.fg("muted", label.padEnd(11))}  ${value}`,
					);
				},
			},
			() => viewCtx.pop(),
		);
	};

	await ctx.ui.custom<string | null>(
		(tui, theme, keybindings, done) => {
			const dashboard = new OverlayListDashboard<string, Task>(
				tui,
				theme,
				keybindings,
				{
					emptyBody: () =>
						mineOnly
							? "No tasks for you. Press f to show all, n to add one."
							: "No tasks yet. Press n to add one.",
					get title(): string {
						return mineOnly ? "My tasks" : "Tasks";
					},
					summary: (tasks) => {
						const count = (status: string) => tasks.filter((t) => t.status === status).length;
						const parts = [[count("in_progress"), "in progress"], [count("pending"), "open"], [count("completed"), "done"]] as const;
						return parts.filter(([n]) => n > 0).map(([n, word]) => `${n} ${word}`).join(" · ");
					},
					footerHints: (task) => taskHints(task, mineOnly, taskById),
					selectedFooterHints: TASKS_SELECTED_HINTS,
					listItems: () => {
						const allTasks = deps.listTasks();
						taskById = new Map(allTasks.map((t) => [t.id, t]));
						return selectTaskRows(allTasks, { mine: mineOnly });
					},
					rowParts: (task, t) => {
						const { state, word } = taskState(task, (id) => taskById.get(id));
						return {
							glyph: stateMark(t, state),
							title: task.subject,
							idLabel: t.fg("dim", `#${task.id}`),
							rightParts: [task.assignee === "user" ? t.fg("accent", "you") : "", stateWord(t, state, word)],
						};
					},
					rowTooltip: (task, t) => buildTaskRowTooltip(task, (id) => taskById.get(id), t),
					onKey: (key, task, selected, notify, viewCtx) => {
						if (matchesOverlayKey(key, "f")) {
							mineOnly = !mineOnly;
							log.debug("tasks_overlay_filter", { mine: mineOnly });
							return "redraw";
						}
						const intent = tasksOverlayIntent(key);
						if (!intent) return false;
						if (intent === "start") {
							if (!deps.startTask) return false;
							if (selected.length > 0) {
								bulkStartTasks(deps, selected, notify);
								return "redraw";
							}
							if (!task) return false;
							const outcome = deps.startTask(task.id);
							log.info("tasks_overlay_start", { taskId: task.id, outcome });
							if (outcome === "blocked") notify(`Task #${task.id} has open blockers.`, "warning");
							else if (outcome === "refused") notify(`Task #${task.id} is completed and cannot be restarted.`, "warning");
							else if (outcome === "unchanged") notify(`Task #${task.id} is already in progress.`, "info");
							else if (outcome === "missing") notify(`No task #${task.id}.`, "warning");
							return "redraw";
						}
						if (intent === "reopen") {
							if (!deps.reopenTask) return false;
							if (selected.length > 0) {
								const { notice, clearSelection } = applyBulkTaskReopen(deps, selected);
								notify(notice.message, notice.level);
								return clearSelection ? "redraw-clear" : "redraw";
							}
							if (!task) return false;
							const outcome = deps.reopenTask(task.id);
							log.info("tasks_overlay_reopen", { taskId: task.id, outcome });
							if (outcome === "unchanged") notify(`Task #${task.id} is already pending.`, "info");
							else if (outcome === "missing") notify(`No task #${task.id}.`, "warning");
							else if (outcome === "applied") notify(`Reopened #${task.id}.`, "info");
							return "redraw";
						}
						if (selected.length > 0) {
							if (intent === "done") {
								const open = selected.filter((t) => t.status !== "completed");
								if (open.some((t) => t.assignee === "user")) {
									if (!viewCtx) return false;
									const selectedSnapshot = [...selected];
									const prompt = bulkTaskCompletionPrompt(open.length);
									log.debug("tasks_overlay_bulk_complete_prompt", {
										selected: selectedSnapshot.length,
										open: open.length,
									});
									viewCtx.stack.push((childCtx) =>
										new InOverlayInputView(childCtx.theme, {
											title: prompt.title,
											label: "Completion note (optional)",
											placeholder: prompt.placeholder,
											onSubmit: (value) => {
												const plan = planTaskCompletion(value);
												if (plan.kind === "complete") {
													// Re-read live task snapshots so concurrent completions/deletions during the prompt are accounted for accurately.
													const liveById = new Map(deps.listTasks().map((t) => [t.id, t]));
													const liveSelected = selectedSnapshot.map((t) => liveById.get(t.id) ?? t);
													const { notice, clearSelection } = applyBulkTaskCompletion(deps, liveSelected, plan.note);
													if (clearSelection) childCtx.clearSelection();
													childCtx.notify(notice.message, notice.level);
												} else {
													log.debug("tasks_overlay_bulk_completion_skipped", {
														reason: plan.reason,
														selected: selectedSnapshot.length,
													});
												}
												childCtx.pop();
											},
											onCancel: () => {
												log.debug("tasks_overlay_bulk_completion_skipped", {
													reason: "cancelled",
													selected: selectedSnapshot.length,
												});
												childCtx.pop();
											},
										}),
									);
									return;
								}
								const { notice, clearSelection } = applyBulkTaskCompletion(deps, selected);
								notify(notice.message, notice.level);
								return clearSelection ? "redraw-clear" : "redraw";
							}
							// Add/edit are single-row by nature: acting on the focused row while rows are picked
							// would silently ignore the selection, so refuse and leave the rows selected.
							log.debug("tasks_overlay_key_refused", { intent, selected: selected.length });
							const label = intent === "add" ? "Add" : "Edit";
							notify(
								`${label} works on one task — clear the selection (Esc) first.`,
								"warning",
							);
							return "redraw";
						}
						if (intent === "add") {
							if (!viewCtx) return false;
							log.debug("tasks_overlay_key", { intent, taskId: task?.id });
							pushAddForm(viewCtx.stack);
							return;
						}
						if (intent === "edit") {
							if (!task || !viewCtx) return false;
							log.debug("tasks_overlay_key", { intent, taskId: task.id });
							const prompt = taskComposePrompt({ id: task.id, subject: task.subject });
							viewCtx.stack.push((childCtx) =>
								new InOverlayInputView(childCtx.theme, {
									title: prompt.title,
									label: "Subject",
									initialValue: prompt.initialValue,
									placeholder: "one line: the task subject",
									validate: (val) => (val.trim() ? undefined : "Subject cannot be empty"),
									onSubmit: (value) => {
										const plan = planTaskCompose(value, { id: task.id, subject: task.subject });
										if (plan.kind === "rename") {
											const updated = deps.updateTaskSubject(plan.id, plan.subject);
											log.info("tasks_overlay_renamed", { taskId: plan.id, updated });
											if (updated) childCtx.notify(`Updated task #${plan.id}.`, "info");
											else childCtx.notify(`No task #${plan.id}.`, "warning");
										} else if (plan.kind === "skip") {
											log.debug("tasks_overlay_compose_skipped", {
												reason: plan.reason,
												taskId: task.id,
											});
										}
										childCtx.pop();
									},
									onCancel: () => {
										log.debug("tasks_overlay_compose_skipped", {
											reason: "cancelled",
											taskId: task.id,
										});
										childCtx.pop();
									},
								}),
							);
							return;
						}
						if (!task) return false;
						// `completeTask` drops a note for a task it finds already done, so never prompt for one.
						if (task.status === "completed") {
							log.debug("tasks_overlay_complete_unchanged", { taskId: task.id });
							notify(`Task #${task.id} is already completed.`, "info");
							return "redraw";
						}
						// The owner closes their own task with an optional note; the agent's task just closes.
						if (task.assignee === "user") {
							if (!viewCtx) return false;
							log.debug("tasks_overlay_key", { intent, taskId: task.id });
							const prompt = taskCompletionPrompt(task);
							viewCtx.stack.push((childCtx) =>
								new InOverlayInputView(childCtx.theme, {
									title: prompt.title,
									label: "Completion note (optional)",
									placeholder: prompt.placeholder,
									onSubmit: (value) => {
										const plan = planTaskCompletion(value);
										if (plan.kind === "complete") {
											log.info("tasks_overlay_complete_by_user", { taskId: task.id });
											const ok = deps.completeTask(task.id, {
												by: "user",
												...(plan.note ? { note: plan.note } : {}),
											});
											if (!ok) {
												childCtx.notify(`Could not complete task #${task.id}.`, "warning");
											}
										} else {
											log.debug("tasks_overlay_completion_skipped", {
												reason: plan.reason,
												taskId: task.id,
											});
										}
										childCtx.pop();
									},
									onCancel: () => {
										log.debug("tasks_overlay_completion_skipped", {
											reason: "cancelled",
											taskId: task.id,
										});
										childCtx.pop();
									},
								}),
							);
							return;
						}
						log.info("tasks_overlay_complete", { taskId: task.id });
						deps.completeTask(task.id, { by: "user" });
						return "redraw";
					},
					onX: (task) => {
						log.info("tasks_overlay_delete", { taskId: task.id });
						deps.deleteTask(task.id);
					},
					selectable: true,
					onXSelected: (tasks, notify) => {
						// Same destructive action `x` does per row, so no confirmation — but the row store can
						// reject a delete, and those ids must be named rather than counted as deleted. Each delete
						// is isolated: a throw on one task must not abort the rest of the selection.
						const { failed, errors } = bulkRemove(tasks, (task) => deps.deleteTask(task.id));
						const names = failed.map((task) => `#${task.id}`);
						log.info("tasks_overlay_bulk_delete", { selected: tasks.length, failed: names.length, errors });
						notify(
							bulkResultMessage("deleted", "task", tasks.length, names),
							names.length === 0 ? "info" : "warning",
						);
					},
				},
				selection,
				done,
				[],
				true,
				forwardNotify,
				DEFAULT_NOTICE_MS,
				(task, viewCtx) => createDetail(task, viewCtx),
			);

			// An empty board has no row to press `n` on, so push the Add form directly inside
			// this same overlay session (#1089). Cancelling it closes cleanly with zero reopen loops.
			if (initialTasks.length === 0) {
				log.debug("tasks_overlay_empty_board");
				pushAddForm(dashboard.viewStack, () => {
					dashboard.dispose();
					done(null);
				});
			}

			return dashboard;
		},
		OVERLAY_OPTS,
	);
}
