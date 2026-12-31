/**
 * Tests for autoCompleteTask() and autoMarkInProgress() task lifecycle helpers.
 * Run with: npx tsx --test tests/node/orchestrator/auto-task-lifecycle.test.ts
 */
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import {
  autoCompleteTask,
  autoMarkInProgress,
} from "../../../extensions/orchestrator/task-lifecycle.js";
import { setGlobalSessionId } from "../../../extensions/shared/file-logger.js";
import { TaskStore } from "../../../extensions/pitasks/task-store.js";
import type { Task } from "../../../extensions/pitasks/types.js";
import {
  publishTaskStore,
  publishTaskTelemetryActive,
  resetSessionBridge,
} from "../../../extensions/shared/session-bridge.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { withIsolatedHome } from "../helpers/isolated-env.js";

let restoreHome: (() => void) | undefined;
before(() => {
  restoreHome = withIsolatedHome(makeTempDir("auto-task-lifecycle-home-"));
  setGlobalSessionId("auto-task-lifecycle-test");
});
after(() => {
  restoreHome?.();
});

/** A store file record: tests write partial payloads, and nothing here normalizes them. */
type RawTask = Partial<Task> & Pick<Task, "id" | "subject" | "status">;

function writeTaskStore(dir: string, fileName: string, tasks: RawTask[]): string {
  const tasksDir = join(dir, ".pi", "tasks");
  mkdirSync(tasksDir, { recursive: true });
  const filePath = join(tasksDir, fileName);
  writeFileSync(filePath, JSON.stringify({ tasks }));
  return filePath;
}

function readTaskStore(filePath: string): RawTask[] {
  return JSON.parse(readFileSync(filePath, "utf-8")).tasks;
}

describe("autoCompleteTask", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = makeTempDir("auto-complete-");
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("completes a pending task with closed telemetry", async () => {
    const storePath = writeTaskStore(tmp, "tasks.json", [
      { id: "1", status: "pending", subject: "Test task" },
    ]);
    const originalNow = Date.now;
    try {
      Date.now = () => 1_000;
      const result = await autoCompleteTask("1", tmp, storePath);
      assert.equal(result, true);
      const tasks = readTaskStore(storePath);
      assert.equal(tasks[0].status, "completed");
      assert.deepEqual(tasks[0].telemetry, { startedAt: 1_000, endedAt: 1_000, inputTokens: 0, outputTokens: 0 });
    } finally {
      Date.now = originalNow;
    }
  });
});

describe("recorded task store path", () => {
  let tmp: string;
  let originalTasks: string | undefined;
  let originalScope: string | undefined;

  beforeEach(() => {
    tmp = makeTempDir("recorded-store-");
    originalTasks = process.env.PI_TASKS;
    originalScope = process.env.PI_TASK_SCOPE;
    // No live store: these assertions are about the recorded path alone.
    resetSessionBridge({ all: true });
  });

  afterEach(() => {
    if (originalTasks === undefined) delete process.env.PI_TASKS;
    else process.env.PI_TASKS = originalTasks;
    if (originalScope === undefined) delete process.env.PI_TASK_SCOPE;
    else process.env.PI_TASK_SCOPE = originalScope;
    rmSync(tmp, { recursive: true, force: true });
  });

  it("completes the recorded store after the environment moves on", async () => {
    const recorded = writeTaskStore(tmp, "tasks.json", [
      { id: "1", status: "in_progress", subject: "Job task" },
    ]);
    const other = join(tmp, "other-list.json");
    writeFileSync(other, JSON.stringify({ tasks: [{ id: "1", status: "in_progress", subject: "Other task" }] }));
    process.env.PI_TASK_SCOPE = "project";
    process.env.PI_TASKS = other;
    let result: boolean;
    try {
      result = await autoCompleteTask("1", tmp, recorded);
    } finally {
      if (originalScope === undefined) delete process.env.PI_TASK_SCOPE;
      else process.env.PI_TASK_SCOPE = originalScope;
      if (originalTasks === undefined) delete process.env.PI_TASKS;
      else process.env.PI_TASKS = originalTasks;
    }
    assert.equal(result, true);
    assert.equal(readTaskStore(recorded)[0].status, "completed");
    assert.equal(readTaskStore(other)[0].status, "in_progress");
  });
});

describe("autoCompleteTask error handling", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = makeTempDir("lifecycle-err-");
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("leaves another list untouched when the recorded task is completed", async () => {
    const tasksDir = join(tmp, ".pi", "tasks");
    mkdirSync(tasksDir, { recursive: true });
    // Session store: task exists but already completed
    writeFileSync(join(tasksDir, "tasks-s1.json"), JSON.stringify({
      tasks: [{ id: "1", status: "completed", subject: "Done" }],
    }));
    // Global store: same ID, pending — should NOT be touched
    const globalPath = join(tasksDir, "tasks.json");
    writeFileSync(globalPath, JSON.stringify({
      tasks: [{ id: "1", status: "pending", subject: "Global task" }],
    }));
    const result = await autoCompleteTask("1", tmp, join(tasksDir, "tasks-s1.json"));
    assert.equal(result, false);
    // Verify global store was NOT mutated
    const globalTasks = readTaskStore(globalPath);
    assert.equal(globalTasks[0].status, "pending");
  });
});

describe("autoCompleteTask update-failure handling", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = makeTempDir("update-fail-");
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("returns false when task completion cannot be persisted", async () => {
    const storePath = writeTaskStore(tmp, "tasks.json", [
      { id: "1", status: "pending", subject: "Task" },
    ]);
    // Inject a factory that returns a store where update() throws
    const throwingFactory = (_path: string) => ({
      get: (id: string) => ({ id, status: "pending", subject: "Task" }),
      update: () => { throw new Error("disk write failed"); },
    });
    const result = await autoCompleteTask("1", tmp, storePath, throwingFactory);
    assert.equal(result, false);
    // Verify actual file was NOT mutated
    const tasks = readTaskStore(storePath);
    assert.equal(tasks[0].status, "pending");
  });
});

describe("concurrent status writes", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = makeTempDir("concurrent-write-");
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("refuses a status write another writer already overwrote", async () => {
    const state = { status: "pending" };
    const store = {
      get: () => ({ id: "1", status: state.status, assignee: "llm" }),
      // A second writer completes the task between our read and our write.
      update: () => {
        state.status = "completed";
        return { changedFields: ["status"] };
      },
    };
    assert.equal(await autoMarkInProgress("1", tmp, join(tmp, "tasks.json"), () => store), false);
    assert.equal(state.status, "completed");
  });
});

describe("live task store bridge resolution", () => {
  let rootDir: string;
  let worktreeDir: string;
  let liveStore: TaskStore | null = null;

  beforeEach(() => {
    rootDir = makeTempDir("bridge-root-");
    worktreeDir = makeTempDir("bridge-wt-");
    const storePath = join(rootDir, ".pi", "tasks", "tasks-s1.json");
    liveStore = new TaskStore(storePath);
    liveStore.create("Bridge task", "desc", {
      type: "local",
      origin: "user",
      session: "s1",
      project: rootDir,
    });
    publishTaskStore(() => liveStore);
  });

  afterEach(() => {
    liveStore?.close();
    liveStore = null;
    resetSessionBridge({ all: true });
    rmSync(rootDir, { recursive: true, force: true });
    rmSync(worktreeDir, { recursive: true, force: true });
  });

  it("skips published store when the job recorded a store in a separate worktree", async () => {
    const worktreeStore = join(worktreeDir, ".pi", "tasks", "tasks-s1.json");
    const marked = await autoMarkInProgress("1", worktreeDir, worktreeStore);
    const completed = await autoCompleteTask("1", worktreeDir, worktreeStore);
    assert.equal(marked, false);
    assert.equal(completed, false);
    assert.equal(liveStore?.get("1")?.status, "pending");
  });

  it("refuses user-assigned tasks in published live store without activating telemetry", async () => {
    const owner = liveStore!.create("Owner step", "desc", {
      type: "local",
      origin: "user",
      session: "s1",
      project: rootDir,
    }, undefined, undefined, "user");
    const activations: Array<{ taskId: string; active: boolean }> = [];
    publishTaskTelemetryActive((taskId, active = true) => {
      activations.push({ taskId, active });
    });
    assert.equal(await autoMarkInProgress(owner.id, rootDir, liveStore!.filePath), false);
    assert.equal(await autoCompleteTask(owner.id, rootDir, liveStore!.filePath), false);
    assert.equal(liveStore?.get(owner.id)?.status, "pending");
    assert.deepEqual(activations, []);
  });

  it("refuses user-assigned tasks in disk fallback without mutating colliding global task", async () => {
    const sessPath = join(worktreeDir, ".pi", "tasks", "tasks-s1.json");
    const globalPath = join(worktreeDir, ".pi", "tasks", "tasks.json");
    const sessStore = new TaskStore(sessPath);
    sessStore.create("Owner step", "desc", {
      type: "local",
      origin: "user",
      session: "s1",
      project: worktreeDir,
    }, undefined, undefined, "user");
    sessStore.close();
    const globalStore = new TaskStore(globalPath);
    globalStore.create("Colliding agent step", "desc", {
      type: "local",
      origin: "user",
      session: "",
      project: worktreeDir,
    });
    globalStore.close();

    assert.equal(await autoMarkInProgress("1", worktreeDir, sessPath), false);
    assert.equal(await autoCompleteTask("1", worktreeDir, sessPath), false);
    assert.equal(readTaskStore(sessPath)[0].status, "pending");
    assert.equal(readTaskStore(globalPath)[0].status, "pending");
  });
});
