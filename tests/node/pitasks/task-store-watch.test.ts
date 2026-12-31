import { after, afterEach, beforeEach, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync, type FSWatcher } from "node:fs";
import { join } from "node:path";
import { TaskStore } from "../../../extensions/pitasks/task-store.js";
import { isolatedChildEnv } from "../helpers/isolated-env.js";
import { makeFileTempDir, makeTempDir, TEST_TMP_BASE } from "../helpers/temp-dirs.js";

const createdBy = { type: "local" as const, origin: "system", session: "", project: "" };
const projectTmpBase = makeFileTempDir("task-watch-project-");
const projectRunRoot = join(projectTmpBase, `task-watch-run-${process.pid}`);
after(() => { rmSync(projectRunRoot, { recursive: true, force: true }); });

const fixtureBases = [
	{
		name: "default-temp",
		createDir(prefix: string): { dir: string; expectedBase: string; cleanup(): void } {
			const dir = makeTempDir(prefix);
			return { dir, expectedBase: TEST_TMP_BASE, cleanup() {} };
		},
	},
	{
		name: "project-local",
		createDir(prefix: string): { dir: string; expectedBase: string; cleanup(): void } {
			mkdirSync(projectRunRoot, { recursive: true });
			const dir = mkdtempSync(join(projectRunRoot, prefix));
			return { dir, expectedBase: projectTmpBase, cleanup() { rmSync(dir, { recursive: true, force: true }); } };
		},
	},
] as const;
let child: string | undefined;
beforeEach(() => { child = process.env.PI_SUBAGENT_CHILD; delete process.env.PI_SUBAGENT_CHILD; });
afterEach(() => { if (child === undefined) delete process.env.PI_SUBAGENT_CHILD; else process.env.PI_SUBAGENT_CHILD = child; });

async function waitFor(check: () => boolean): Promise<void> {
	const deadline = performance.now() + 3_000;
	while (!check() && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
	assert.ok(check(), "watcher should notify within 3000ms");
}

const taskStoreModuleUrl = new URL("../../../extensions/pitasks/task-store.ts", import.meta.url).href;

function runStoreProcess(home: string, sessionId: string, logLevel: string, body: string, args: string[] = []): string {
	const script = `process.chdir(process.env.HOME); const { TaskStore } = await import(${JSON.stringify(taskStoreModuleUrl)}); ${body}`;
	const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, ...args], {
		cwd: process.cwd(),
		env: isolatedChildEnv(home, { __PI_CONFIG_SESSION_ID: sessionId, __PI_PARENT_SESSION_ID: "", PI_LOG_PITASKS: logLevel }),
		timeout: 20_000,
	});
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr.toString());
	return readFileSync(join(home, ".pi", "logs", "pitasks", sessionId, "main.log"), "utf8");
}

for (const base of fixtureBases) {
	it(`notifies after repeated external atomic replacements on the ${base.name} base, for initially missing or existing files`, async () => {
		for (const existing of [false, true]) {
			const fixture = base.createDir("task-watch-");
			const file = join(fixture.dir, "tasks.json");
			if (existing) writeFileSync(file, JSON.stringify({ nextId: 1, tasks: [] }));
			const store = new TaskStore(file);
			let notifications = 0;
			store.setOnChange(() => { notifications++; });
			try {
				assert.ok(realpathSync(fixture.dir).startsWith(realpathSync(fixture.expectedBase)));
				for (let i = 1; i <= 3; i++) {
					const baseline = notifications;
					writeFileSync(file + ".external", JSON.stringify({ nextId: i, tasks: [] }));
					renameSync(file + ".external", file);
					await waitFor(() => notifications > baseline);
				}
			} finally {
				store.close();
				fixture.cleanup();
			}
		}
	});

	it(`notifies external changes after an immediate local write-close-reopen on the ${base.name} base`, async () => {
		const fixture = base.createDir("task-watch-");
		const file = join(fixture.dir, "tasks.json");
		const store = new TaskStore(file);
		let subjects: string[] = [];
		store.setOnChange(() => { subjects = store.list().map(task => task.subject); });
		try {
			assert.ok(realpathSync(fixture.dir).startsWith(realpathSync(fixture.expectedBase)));
			store.create("local", "", createdBy);
			assert.deepEqual(subjects, ["local"], "local notifications remain synchronous");
			store.close(); store.reopen(); store.reopen();
			const data = JSON.parse(readFileSync(file, "utf8"));
			data.tasks[0].subject = "external";
			writeFileSync(file + ".external", JSON.stringify(data));
			renameSync(file + ".external", file);
			await waitFor(() => subjects.includes("external"));
			assert.equal(JSON.parse(readFileSync(file, "utf8")).tasks[0].subject, "external");
		} finally {
			store.close();
			fixture.cleanup();
		}
	});
}

it("observes atomic replacements and in-place writes to a symlink target in another directory", async () => {
	const file = join(makeTempDir("task-watch-link-"), "tasks.json");
	const target = join(makeTempDir("task-watch-target-"), "target.json");
	writeFileSync(target, JSON.stringify({ nextId: 1, tasks: [] }));
	symlinkSync(target, file);
	const store = new TaskStore(file);
	let notifications = 0;
	store.setOnChange(() => { notifications++; });
	try {
		for (const atomic of [false, true]) {
			for (let i = 2; i <= 3; i++) {
				const baseline = notifications;
				writeFileSync(atomic ? target + ".tmp" : target, JSON.stringify({ nextId: i, tasks: [] }));
				if (atomic) renameSync(target + ".tmp", target);
				await waitFor(() => notifications > baseline);
			}
		}
	} finally { store.close(); }
});

it("tolerates a symlink cycle without hanging", async () => {
	const first = join(makeTempDir("task-watch-cycle-a-"), "a.json");
	const second = join(makeTempDir("task-watch-cycle-b-"), "b.json");
	const third = join(makeTempDir("task-watch-cycle-c-"), "c.json");
	symlinkSync(second, first);
	symlinkSync(third, second);
	symlinkSync(first, third);
	const store = new TaskStore(first);
	let nextId = 0;
	store.setOnChange(() => { nextId = store.snapshot().nextId; });
	try {
		writeFileSync(third + ".real", JSON.stringify({ nextId: 4, tasks: [] }));
		renameSync(third + ".real", third);
		await waitFor(() => nextId === 4);
	} finally { store.close(); }
});

it("local saves replace the configured symlink without writing its target", async () => {
	const file = join(makeTempDir("task-watch-link-save-"), "tasks.json");
	const target = join(makeTempDir("task-watch-target-save-"), "target.json");
	const original = JSON.stringify({ nextId: 1, tasks: [] });
	writeFileSync(target, original);
	symlinkSync(target, file);
	const store = new TaskStore(file);
	let notifications = 0;
	store.setOnChange(() => { notifications++; });
	try {
		store.create("local", "", createdBy);
		assert.equal(lstatSync(file).isSymbolicLink(), false);
		assert.equal(readFileSync(target, "utf8"), original);
		await waitFor(() => notifications > 1);
		const baseline = notifications;
		writeFileSync(file + ".external", JSON.stringify({ nextId: 2, tasks: [] }));
		renameSync(file + ".external", file);
		await waitFor(() => notifications > baseline);
	} finally { store.close(); }
});

it("reopen restores notifications after a watcher error", async () => {
	const file = join(makeTempDir("task-watch-error-"), "tasks.json");
	const store = new TaskStore(file);
	let notifications = 0;
	store.setOnChange(() => { notifications++; });
	try {
		// Native resource exhaustion is nondeterministic; inject its error on the real handle.
		const watcher = (store as unknown as { _watcher: FSWatcher })._watcher;
		watcher.close();
		watcher.emit("error", new Error("injected watcher failure"));
		store.reopen();
		writeFileSync(file, JSON.stringify({ nextId: 1, tasks: [] }));
		await waitFor(() => notifications > 0);
	} finally { store.close(); }
});

it("does not log corrupt task contents", () => {
	const home = makeTempDir("task-watch-private-log-");
	const file = join(home, "tasks.json");
	writeFileSync(file, "SECRET");
	const logs = runStoreProcess(home, "privacy-test", "error", "const s = new TaskStore(process.argv[1]); s.close();", [file]);
	assert.match(logs, /\[error\] \[pitasks\] task_store_load_failed/);
	assert.ok(!logs.includes("SECRET"), "task contents must not appear in parse-error diagnostics");
});

it("preserves a corrupt task file once before saving over it", () => {
	const home = makeTempDir("task-watch-corrupt-preserve-");
	const file = join(home, "tasks.json");
	writeFileSync(file, "SECRET_CORRUPT_ONE");
	const body = `const { writeFileSync } = await import('node:fs'); const by = ${JSON.stringify(createdBy)}; const s = new TaskStore(process.argv[1]); s.create('first', '', by); writeFileSync(process.argv[1], 'SECRET_CORRUPT_TWO'); s.create('second', '', by); s.close();`;
	const logs = runStoreProcess(home, "corrupt-preserve-test", "warn", body, [file]);
	assert.equal(readFileSync(file + ".corrupt", "utf8"), "SECRET_CORRUPT_ONE");
	assert.equal(JSON.parse(readFileSync(file, "utf8")).tasks.at(-1).subject, "second");
	assert.match(logs, /\[warn\] \[pitasks\] task_store_corrupt_preserved/);
	assert.ok(!logs.includes("SECRET_CORRUPT_ONE") && !logs.includes("SECRET_CORRUPT_TWO"));
});

it("stat-caches TaskStore.load() across unchanged reads and reloads after external atomic replacement (#1162)", () => {
	const dir = makeTempDir("task-store-stat-cache-");
	const file = join(dir, "tasks.json");
	const store = new TaskStore(file);
	try {
		const created = store.create("Initial", "body", createdBy);
		const firstList = store.list();
		const secondList = store.list();
		const fetched = store.get(created.id);
		assert.strictEqual(firstList[0], secondList[0], "unchanged file should skip re-parsing");
		assert.strictEqual(fetched, firstList[0]);

		const raw = JSON.parse(readFileSync(file, "utf8"));
		raw.tasks[0].subject = "External update";
		writeFileSync(file + ".ext", JSON.stringify(raw));
		renameSync(file + ".ext", file);

		const reloaded = store.list();
		assert.equal(reloaded[0].subject, "External update");
		assert.notStrictEqual(reloaded[0], firstList[0]);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("steals stale dead-PID locks immediately (#1166)", () => {
	const dir = makeTempDir("task-store-lock-stale-");
	const file = join(dir, "tasks.json");
	const lockFile = `${file}.lock`;
	const store = new TaskStore(file);
	try {
		const deadChild = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
		assert.ok(deadChild.pid);
		writeFileSync(lockFile, String(deadChild.pid));
		const t0 = performance.now();
		store.create("After stale lock", "body", createdBy);
		assert.ok(performance.now() - t0 < 500, "stale lock should be stolen immediately");
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("waits on live locks without CPU spin (#1166)", async () => {
	const dir = makeTempDir("task-store-lock-sleep-");
	const file = join(dir, "tasks.json");
	const lockFile = `${file}.lock`;
	const store = new TaskStore(file);
	try {
		const holder = spawn(process.execPath, [
			"-e",
			`const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(lockFile)}, String(process.pid), { flag: 'wx' }); setTimeout(() => { try { fs.unlinkSync(${JSON.stringify(lockFile)}); } catch {} }, 200);`,
		], { stdio: "ignore" });
		const lockDeadline = performance.now() + 2_000;
		while (!existsSync(lockFile) && performance.now() < lockDeadline) {
			await new Promise(resolve => setTimeout(resolve, 10));
		}
		assert.ok(existsSync(lockFile), "holder child must create lock file");

		const cpuBefore = process.cpuUsage();
		const wallBefore = performance.now();
		const created = store.create("After live lock", "body", createdBy);
		const wallElapsed = performance.now() - wallBefore;
		const cpuDeltaMs = process.cpuUsage(cpuBefore);
		const totalCpuMs = (cpuDeltaMs.user + cpuDeltaMs.system) / 1000;

		await new Promise<void>(resolve => holder.on("exit", () => resolve()));
		assert.equal(created.subject, "After live lock");
		assert.ok(wallElapsed >= 100, `expected lock wait >= 100ms, got ${wallElapsed.toFixed(1)}ms`);
		assert.ok(totalCpuMs < Math.max(80, wallElapsed * 0.5), `expected low CPU during Atomics.wait lock sleep, used ${totalCpuMs.toFixed(1)}ms over ${wallElapsed.toFixed(1)}ms`);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
