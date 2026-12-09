/**
 * #1434 — Fast, bounded idle task reminders for headless supervised COMS peers.
 * Exercises pure helpers in extensions/pitasks/reminders.ts and live timer
 * wiring in extensions/pitasks/index.ts with controlled clocks and temp stores.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	HEADLESS_IDLE_BACKOFF_MULTIPLIERS,
	HEADLESS_IDLE_MAX_NUDGES,
	countActiveAsyncAgents,
	decideHeadlessIdleReminder,
	headlessIdleReminderContent,
	openTasksFingerprint,
	selectUnblockedOpenTasks,
} from "../../../extensions/pitasks/reminders.ts";
import * as indexModule from "../../../extensions/pitasks/index.ts";
import registerPitasks from "../../../extensions/pitasks/index.ts";
import { SETTINGS_KEYS } from "../../../extensions/orchestrator/project-settings.ts";
import {
	publishWorkloadSources,
	resetSessionBridge,
} from "../../../extensions/shared/session-bridge.ts";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { useSupportedPiVersion } from "../helpers/pi-version-env.js";

useSupportedPiVersion();

const MIN = 60_000;
const BASE_MS = 2 * MIN;
const T0 = Date.parse("2026-01-01T12:00:00.000Z");

function mkTask(overrides: Partial<{
	id: string;
	subject: string;
	status: "pending" | "in_progress" | "completed";
	assignee: "llm" | "user";
	blockedBy: string[];
	createdAt: number;
	completedAt: string | null;
}> = {}) {
	const createdAt = overrides.createdAt ?? T0;
	const iso = new Date(createdAt).toISOString();
	const status = overrides.status ?? "in_progress";
	return {
		id: overrides.id ?? "1",
		subject: overrides.subject ?? `Secret subject ${overrides.id ?? "1"}`,
		description: "",
		status,
		assignee: overrides.assignee ?? "llm",
		blocks: [],
		blockedBy: overrides.blockedBy ?? [],
		metadata: {},
		createdBy: { type: "local" as const, origin: "system", session: "", project: "" },
		createdAt,
		updatedAt: createdAt,
		statusHistory: {
			pending_at: iso,
			in_progress_at: status === "in_progress" ? iso : null,
			completed_at: overrides.completedAt ?? (status === "completed" ? iso : null),
			deleted_at: null,
		},
	};
}

function baseDecisionParams(overrides: Partial<Parameters<typeof decideHeadlessIdleReminder>[0]> = {}) {
	return {
		supervisedPeer: true,
		enabled: true,
		agentBusy: false,
		activeAsyncCount: 0,
		idleSince: T0,
		lastNudgeAt: 0,
		nudgeCount: 0,
		now: T0 + BASE_MS,
		baseDelayMs: BASE_MS,
		tasks: [mkTask({ id: "4", status: "in_progress" })],
		...overrides,
	};
}

describe("#1434 settings schema", () => {
	it("declares task_headless_idle_reminder_minutes with expected bounds", () => {
		const def = SETTINGS_KEYS.task_headless_idle_reminder_minutes;
		assert.ok(def, "setting key must exist in settings-keys.json");
		assert.equal(def.type, "int");
		assert.equal(def.default, 2);
		assert.equal(def.min, 1);
		assert.equal(def.max, 30);
		assert.equal(def.env, "PI_TASK_HEADLESS_IDLE_REMINDER_MINUTES");
		assert.equal(def.group, "Tasks");
	});
});

describe("#1434 pure helpers", () => {
	it("countActiveAsyncAgents counts running/queued non-fireAndForget agents for the current session only", () => {
		assert.equal(countActiveAsyncAgents(undefined), 0);
		assert.equal(countActiveAsyncAgents([]), 0);
		assert.equal(
			countActiveAsyncAgents([{ status: "running" }, { status: "queued" }, { status: "complete" }]),
			2,
		);
		assert.equal(
			countActiveAsyncAgents([
				{ status: "complete" },
				{ status: "failed" },
				{ status: "running", fireAndForget: true },
				{ status: "queued", fireAndForget: true },
			]),
			0,
		);
		assert.equal(
			countActiveAsyncAgents(
				[
					{ status: "running", sessionId: "session-old" },
					{ status: "queued", sessionId: "session-old" },
					{ status: "running", sessionId: "session-cur" },
					{ status: "running" },
				],
				"session-cur",
			),
			2,
		);
	});

	it("selectUnblockedOpenTasks excludes user/completed/blocked tasks and orders in_progress first", () => {
		const tasks = [
			mkTask({ id: "1", status: "completed" }),
			mkTask({ id: "2", status: "pending" }),
			mkTask({ id: "3", status: "pending", assignee: "user" }),
			mkTask({ id: "4", status: "in_progress" }),
			mkTask({ id: "5", status: "pending", blockedBy: ["4"] }),
			mkTask({ id: "6", status: "pending", blockedBy: ["3"] }),
			mkTask({ id: "7", status: "pending", blockedBy: ["1"] }),
			mkTask({ id: "8", status: "pending", blockedBy: ["99"] }),
			mkTask({ id: "10", status: "pending" }),
		];
		assert.deepEqual(
			selectUnblockedOpenTasks(tasks).map((t) => t.id),
			["4", "2", "7", "8", "10"],
		);
	});

	it("openTasksFingerprint ignores telemetry/completed tasks but tracks structure and blocker lists", () => {
		const inProgress = [mkTask({ id: "4", status: "in_progress", subject: "Alpha" })];
		const withTelemetry = [
			{
				...mkTask({ id: "4", status: "in_progress", subject: "Beta" }),
				telemetry: { startedAt: T0, inputTokens: 999, outputTokens: 123 },
			},
		];
		assert.equal(openTasksFingerprint(inProgress), openTasksFingerprint(withTelemetry));
		assert.notEqual(
			openTasksFingerprint(inProgress),
			openTasksFingerprint([mkTask({ id: "4", status: "pending" })]),
		);
		assert.notEqual(
			openTasksFingerprint([mkTask({ id: "4", status: "pending", blockedBy: ["2", "3"] })]),
			openTasksFingerprint([mkTask({ id: "4", status: "pending", blockedBy: ["2,3"] })]),
		);
	});

	it("decideHeadlessIdleReminder skips for each disqualifying condition", () => {
		const cases: Array<[string, Partial<Parameters<typeof decideHeadlessIdleReminder>[0]>]> = [
			["not-supervised", { supervisedPeer: false }],
			["disabled", { enabled: false }],
			["disabled", { baseDelayMs: 0 }],
			["busy", { agentBusy: true }],
			["workload-unknown", { activeAsyncCount: null }],
			["active-async", { activeAsyncCount: 1 }],
			["not-idle", { idleSince: null }],
			["cooldown", { now: T0 + BASE_MS - 1 }],
			["cooldown", { nudgeCount: 1, lastNudgeAt: T0 + 2 * MIN, now: T0 + 6 * MIN }],
			["no-unblocked-tasks", {
				tasks: [
					mkTask({ id: "1", status: "pending", assignee: "user" }),
					mkTask({ id: "2", status: "pending", blockedBy: ["1"] }),
				],
			}],
		];
		for (const [reason, overrides] of cases) {
			assert.equal(
				decideHeadlessIdleReminder(baseDecisionParams(overrides)).reason,
				reason,
				`expected reason ${reason} for overrides ${JSON.stringify(overrides)}`,
			);
		}
	});

	it("decideHeadlessIdleReminder escalates nudges 1x → 2.5x → 5x then caps at HEADLESS_IDLE_MAX_NUDGES", () => {
		assert.equal(HEADLESS_IDLE_MAX_NUDGES, HEADLESS_IDLE_BACKOFF_MULTIPLIERS.length);
		const n1 = decideHeadlessIdleReminder(baseDecisionParams());
		assert.equal(n1.fire, true);
		assert.equal(n1.nextNudgeCount, 1);
		assert.equal(n1.effectiveDelayMs, 2 * MIN);

		const n2 = decideHeadlessIdleReminder(
			baseDecisionParams({ nudgeCount: 1, lastNudgeAt: T0 + 2 * MIN, now: T0 + 7 * MIN }),
		);
		assert.equal(n2.fire, true);
		assert.equal(n2.nextNudgeCount, 2);
		assert.equal(n2.effectiveDelayMs, 5 * MIN);

		const n3 = decideHeadlessIdleReminder(
			baseDecisionParams({ nudgeCount: 2, lastNudgeAt: T0 + 7 * MIN, now: T0 + 17 * MIN }),
		);
		assert.equal(n3.fire, true);
		assert.equal(n3.nextNudgeCount, 3);
		assert.equal(n3.effectiveDelayMs, 10 * MIN);

		const capped = decideHeadlessIdleReminder(
			baseDecisionParams({ nudgeCount: HEADLESS_IDLE_MAX_NUDGES, lastNudgeAt: T0 + 17 * MIN, now: T0 + 180 * MIN }),
		);
		assert.equal(capped.reason, "backoff-capped");
	});

	it("headlessIdleReminderContent formats open IDs and counts without leaking subjects", () => {
		const content = headlessIdleReminderContent(
			[mkTask({ id: "4", subject: "TopSecret" }), mkTask({ id: "7", status: "pending", subject: "Private" })],
			2,
			1,
			3,
		);
		assert.match(content, /#4, #7/);
		assert.match(content, /0 active async agents/);
		assert.match(content, /nudge 1\/3/);
		assert.equal(content.includes("TopSecret"), false);
		assert.equal(content.includes("Private"), false);
	});
});

interface BootOptions {
	supervised?: boolean;
	settings?: Record<string, unknown>;
	ctxCwd?: string;
	ctxSettings?: Record<string, unknown>;
	sessionId?: string;
	publishWorkload?: boolean;
	initialNow?: number;
	shouldThrowSend?: () => boolean;
}

function bootPeer(tasks: any[], opts: BootOptions = {}) {
	const cwd = makeTempDir("pitasks-headless-");
	const storePath = join(cwd, "tasks.json");
	writeFileSync(storePath, JSON.stringify({ nextId: tasks.length + 1, tasks }));
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(
		join(cwd, ".pi", "pi-config-settings.json"),
		JSON.stringify({
			task_reminder_enabled: true,
			task_reminder_interval_minutes: 10,
			task_stale_in_progress_enabled: true,
			task_stale_in_progress_minutes: 30,
			task_headless_idle_reminder_minutes: 2,
			...(opts.settings ?? {}),
		}),
	);

	let extraCtxDir: string | null = null;
	let ctxCwd = opts.ctxCwd;
	if (opts.ctxSettings) {
		extraCtxDir = makeTempDir("pitasks-headless-ctx-");
		mkdirSync(join(extraCtxDir, ".pi"), { recursive: true });
		writeFileSync(
			join(extraCtxDir, ".pi", "pi-config-settings.json"),
			JSON.stringify(opts.ctxSettings),
		);
		ctxCwd = extraCtxDir;
	}

	let nowMs = opts.initialNow ?? T0;
	const origDateNow = Date.now;
	Date.now = () => nowMs;

	const ticks: Array<() => void> = [];
	const prevSetInterval = global.setInterval;
	const prevCwd = process.cwd();
	const prevTasks = process.env.PI_TASKS;
	const prevSubagent = process.env.PI_SUBAGENT_CHILD;
	const prevSupervised = process.env.PI_COMS_SUPERVISED_PEER;
	const prevEnvMin = process.env.PI_TASK_HEADLESS_IDLE_REMINDER_MINUTES;

	global.setInterval = ((fn: () => void) => {
		ticks.push(fn);
		return { unref() {} } as any;
	}) as typeof setInterval;
	process.env.PI_TASKS = storePath;
	delete process.env.PI_SUBAGENT_CHILD;
	delete process.env.PI_TASK_HEADLESS_IDLE_REMINDER_MINUTES;
	if (opts.supervised ?? true) {
		process.env.PI_COMS_SUPERVISED_PEER = "1";
	} else {
		delete process.env.PI_COMS_SUPERVISED_PEER;
	}
	process.chdir(cwd);

	if (opts.publishWorkload !== false) {
		publishWorkloadSources({ agents: () => [], crons: () => [] }, opts.sessionId);
	}

	const sent: Array<{ message: any; options: any }> = [];
	const handlers = new Map<string, Array<(event: any, ctx: any) => Promise<void>>>();
	const pi = {
		on(name: string, handler: any) {
			(handlers.get(name) ?? handlers.set(name, []).get(name)!).push(handler);
		},
		registerTool() {},
		registerCommand() {},
		sendMessage(message: any, options?: any) {
			if (opts.shouldThrowSend?.()) {
				throw new Error("simulated send failure");
			}
			sent.push({ message, options });
		},
		events: new EventEmitter(),
	};
	registerPitasks(pi as any);

	const defaultCtx = {
		cwd: ctxCwd ?? cwd,
		ui: { setWidget() {} },
		...(opts.sessionId ? { sessionManager: { getSessionId: () => opts.sessionId } } : {}),
	};
	const emit = async (name: string, event: any = {}, ctx: any = defaultCtx) => {
		for (const handler of handlers.get(name) ?? []) await handler(event, ctx);
	};

	return {
		sent,
		cwd,
		ctxCwd: ctxCwd ?? cwd,
		storePath,
		emit,
		advance: (ms: number) => { nowMs += ms; },
		now: () => nowMs,
		tick: () => { for (const fn of ticks) fn(); },
		reminders: () => sent.filter((s) => s.message?.customType === "task-focus-reminder"),
		restore: async () => {
			try {
				resetSessionBridge({ all: true });
				await emit("session_shutdown");
			} finally {
				Date.now = origDateNow;
				global.setInterval = prevSetInterval;
				process.chdir(prevCwd);
				if (prevTasks === undefined) delete process.env.PI_TASKS;
				else process.env.PI_TASKS = prevTasks;
				if (prevSubagent === undefined) delete process.env.PI_SUBAGENT_CHILD;
				else process.env.PI_SUBAGENT_CHILD = prevSubagent;
				if (prevSupervised === undefined) delete process.env.PI_COMS_SUPERVISED_PEER;
				else process.env.PI_COMS_SUPERVISED_PEER = prevSupervised;
				if (prevEnvMin === undefined) delete process.env.PI_TASK_HEADLESS_IDLE_REMINDER_MINUTES;
				else process.env.PI_TASK_HEADLESS_IDLE_REMINDER_MINUTES = prevEnvMin;
				rmSync(cwd, { recursive: true, force: true });
				if (extraCtxDir) rmSync(extraCtxDir, { recursive: true, force: true });
			}
		},
	};
}

async function runReminderTurn(
	h: ReturnType<typeof bootPeer>,
	content: string,
	usage?: { input: number; output: number },
) {
	await h.emit("before_agent_start", {
		messageType: "custom",
		message: { customType: "task-focus-reminder", content },
	});
	await h.emit("turn_start");
	h.advance(10_000);
	await h.emit("turn_end", {
		message: usage ? { role: "assistant", usage } : { role: "assistant" },
	});
	await h.emit("agent_settled");
}

describe("#1434 headless supervised peer timer wiring", () => {
	it("fires followUp nudge after 2m idle for an open task", async () => {
		const h = bootPeer([mkTask({ id: "4", status: "in_progress", createdAt: T0 })]);
		try {
			await h.emit("session_start", { reason: "startup" });
			h.advance(1 * MIN);
			h.tick();
			assert.equal(h.reminders().length, 0, "must not fire before 2m threshold");

			h.advance(1 * MIN);
			h.tick();
			assert.equal(h.reminders().length, 1);
			assert.equal(h.reminders()[0].options?.triggerTurn, true);
			assert.equal(h.reminders()[0].options?.deliverAs, "followUp");
			assert.match(h.reminders()[0].message.content, /#4/);
			assert.match(h.reminders()[0].message.content, /0 active async agents/);
			assert.match(h.reminders()[0].message.content, /nudge 1\/3/);
		} finally {
			await h.restore();
		}
	});

	it("suppresses nudges while agentBusy is true", async () => {
		const h = bootPeer([mkTask({ id: "4", status: "in_progress" })]);
		try {
			await h.emit("before_agent_start", { messageType: "user", prompt: "work" });
			await h.emit("turn_start");
			h.advance(10 * MIN);
			h.tick();
			assert.equal(h.reminders().length, 0);
		} finally {
			await h.restore();
		}
	});

	it("starts the idle clock at agent_settled, not turn_end, and fires 2m later", async () => {
		const h = bootPeer([mkTask({ id: "4", status: "in_progress" })]);
		try {
			await h.emit("before_agent_start", { messageType: "user", prompt: "multi-turn work" });
			await h.emit("turn_start");
			await h.emit("turn_end", { message: { role: "assistant" } });

			h.advance(5 * MIN);
			h.tick();
			assert.equal(h.reminders().length, 0, "continuing run must remain ineligible until agent_settled");

			await h.emit("agent_settled");
			h.advance(1 * MIN);
			h.tick();
			assert.equal(h.reminders().length, 0, "idle clock begins at agent_settled");

			h.advance(1 * MIN);
			h.tick();
			assert.equal(h.reminders().length, 1, "fires 2m after agent_settled");
		} finally {
			await h.restore();
		}
	});

	it("suppresses nudges while a current-session async agent is running or queued, and ignores other sessions' agents", async () => {
		const h = bootPeer([mkTask({ id: "4", status: "in_progress" })], { sessionId: "sess-a" });
		try {
			await h.emit("session_start", { reason: "startup" });
			let agents: any[] = [
				{ id: "a1", agent: "worker", task: "check", status: "running", startedAt: T0, taskId: "-1", sessionId: "sess-a" },
			];
			publishWorkloadSources({ agents: () => agents, crons: () => [] }, "sess-a");

			h.advance(5 * MIN);
			h.tick();
			assert.equal(h.reminders().length, 0);

			agents = [
				{ id: "a1", agent: "worker", task: "check", status: "queued", startedAt: T0, taskId: "4", sessionId: "sess-a" },
			];
			h.advance(5 * MIN);
			h.tick();
			assert.equal(h.reminders().length, 0);

			agents = [
				{ id: "a1", agent: "worker", task: "check", status: "complete", startedAt: T0, taskId: "4", sessionId: "sess-a" },
			];
			h.tick();
			assert.equal(h.reminders().length, 1);
		} finally {
			await h.restore();
		}

		const h2 = bootPeer([mkTask({ id: "4", status: "in_progress" })], { sessionId: "sess-new" });
		try {
			await h2.emit("session_start", { reason: "resume" });
			publishWorkloadSources(
				{
					agents: () => [
						{ id: "old-job", agent: "worker", task: "stale", status: "running", startedAt: T0, taskId: "9", sessionId: "sess-old" } as any,
					],
					crons: () => [],
				},
				"sess-new",
			);
			h2.advance(2 * MIN);
			h2.tick();
			assert.equal(h2.reminders().length, 1, "retained running agents from another session must not block");
		} finally {
			await h2.restore();
		}
	});

	it("retains named workload session key when a later context omits sessionId", async () => {
		const h = bootPeer([mkTask({ id: "4", status: "in_progress" })], { sessionId: "sess-named" });
		try {
			await h.emit("session_start", { reason: "startup" });
			publishWorkloadSources(
				{
					agents: () => [
						{ id: "a1", agent: "worker", task: "running", status: "running", startedAt: T0, taskId: "4", sessionId: "sess-named" } as any,
					],
					crons: () => [],
				},
				"sess-named",
			);
			await h.emit("before_agent_start", { messageType: "user", prompt: "go" }, { cwd: h.cwd, ui: { setWidget() {} } });
			await h.emit("turn_start", {}, { cwd: h.cwd, ui: { setWidget() {} } });
			await h.emit("turn_end", { message: { role: "assistant" } }, { cwd: h.cwd, ui: { setWidget() {} } });
			await h.emit("agent_settled", {}, { cwd: h.cwd, ui: { setWidget() {} } });

			h.advance(5 * MIN);
			h.tick();
			assert.equal(h.reminders().length, 0, "named workload source must remain bound despite omitted sessionId");
		} finally {
			await h.restore();
		}
	});

	it("suppresses nudges when no matching workload source is published", async () => {
		const h = bootPeer([mkTask({ id: "4", status: "in_progress" })], {
			sessionId: "sess-unpub",
			publishWorkload: false,
		});
		try {
			await h.emit("session_start", { reason: "startup" });
			h.advance(10 * MIN);
			h.tick();
			assert.equal(h.reminders().length, 0, "absent workload source must not be treated as zero active async agents");
		} finally {
			await h.restore();
		}
	});

	it("escalates headless backoff 2m -> 5m -> 10m across reminder turns (with token telemetry writes) and caps at 3", async () => {
		const h = bootPeer([mkTask({ id: "4", status: "in_progress" })]);
		try {
			await h.emit("session_start", { reason: "startup" });
			indexModule.setTaskTelemetryActive("4", true);

			h.advance(2 * MIN);
			h.tick();
			assert.equal(h.reminders().length, 1);
			assert.match(h.reminders()[0].message.content, /nudge 1\/3/);

			await runReminderTurn(h, h.reminders()[0].message.content, { input: 500, output: 120 });
			h.advance(4 * MIN);
			h.tick();
			assert.equal(h.reminders().length, 1);

			h.advance(1 * MIN);
			h.tick();
			assert.equal(h.reminders().length, 2);
			assert.match(h.reminders()[1].message.content, /nudge 2\/3/);

			await runReminderTurn(h, h.reminders()[1].message.content, { input: 500, output: 120 });
			h.advance(9 * MIN);
			h.tick();
			assert.equal(h.reminders().length, 2);

			h.advance(1 * MIN);
			h.tick();
			assert.equal(h.reminders().length, 3);
			assert.match(h.reminders()[2].message.content, /nudge 3\/3/);

			await runReminderTurn(h, h.reminders()[2].message.content, { input: 500, output: 120 });
			h.advance(120 * MIN);
			h.tick();
			assert.equal(h.reminders().length, 3, "cap must hold without a real turn");
		} finally {
			await h.restore();
		}
	});


	it("resets headless backoff after a real non-reminder turn", async () => {
		const h = bootPeer([mkTask({ id: "4", status: "in_progress" })]);
		try {
			await h.emit("session_start", { reason: "startup" });
			h.advance(2 * MIN);
			h.tick();
			h.advance(5 * MIN);
			h.tick();
			h.advance(10 * MIN);
			h.tick();
			assert.equal(h.reminders().length, 3);

			await h.emit("before_agent_start", { messageType: "user", prompt: "new instruction" });
			await h.emit("turn_start");
			await h.emit("turn_end", { message: { role: "assistant" } });
			await h.emit("agent_settled");

			h.advance(2 * MIN);
			h.tick();
			assert.equal(h.reminders().length, 4);
			assert.match(h.reminders()[3].message.content, /nudge 1\/3/);
		} finally {
			await h.restore();
		}
	});

	it("resets headless backoff on structural open-task state change", async () => {
		const h = bootPeer([
			mkTask({ id: "4", status: "in_progress", createdAt: T0 }),
			mkTask({ id: "5", status: "pending", createdAt: T0 }),
		]);
		try {
			await h.emit("session_start", { reason: "startup" });
			h.advance(2 * MIN);
			h.tick();
			h.advance(5 * MIN);
			h.tick();
			h.advance(10 * MIN);
			h.tick();
			assert.equal(h.reminders().length, 3);

			indexModule.updateTask("4", { status: "completed" });
			h.tick();
			assert.equal(h.reminders().length, 3, "state change re-arms idle clock for full 2m");

			h.advance(2 * MIN);
			h.tick();
			assert.equal(h.reminders().length, 4);
			assert.match(h.reminders()[3].message.content, /nudge 1\/3/);
			assert.match(h.reminders()[3].message.content, /#5/);
		} finally {
			await h.restore();
		}
	});


	it("leaves interactive TUI sessions on existing 30m stale threshold", async () => {
		const h = bootPeer([mkTask({ id: "4", status: "in_progress", createdAt: T0 })], {
			supervised: false,
		});
		try {
			await h.emit("session_start", { reason: "startup" });
			h.advance(15 * MIN);
			h.tick();
			assert.equal(h.reminders().length, 0);

			h.advance(16 * MIN);
			h.tick();
			assert.equal(h.reminders().length, 1);
			assert.match(h.reminders()[0].message.content, /stuck in progress \(>30m/);
		} finally {
			await h.restore();
		}
	});
});
