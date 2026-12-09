/** #968 A — pitasks pidash bridge: list request, task operations, live broadcast. */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import pitasks, { createTask, taskStore } from "../../../extensions/pitasks/index.ts";
import { autoCompleteTask, autoMarkInProgress } from "../../../extensions/orchestrator/task-lifecycle.ts";
import { useSupportedPiVersion } from "../helpers/pi-version-env.js";

useSupportedPiVersion();

type Handler = (data: unknown) => void;

interface Captured {
  commands: Map<string, any>;
  events: Array<{ channel: string; data: unknown }>;
}

function bootPitasks(): { pi: any; captured: Captured; fire: (channel: string, data?: unknown) => void } {
  const listeners = new Map<string, Handler[]>();
  const captured: Captured = { commands: new Map(), events: [] };
  const pi: any = {
    registerCommand: (name: string, opts: any) => { captured.commands.set(name, opts); },
    registerTool: () => {},
    on: () => {},
    sendMessage: () => {},
    events: {
      emit: (channel: string, data: unknown) => { captured.events.push({ channel, data }); },
      on: (channel: string, handler: Handler) => {
        if (!listeners.has(channel)) listeners.set(channel, []);
        listeners.get(channel)!.push(handler);
        return () => {};
      },
    },
  };
  const prev = process.env.PI_SUBAGENT_CHILD;
  const prevOneshot = process.env.PI_ONESHOT;
  delete process.env.PI_SUBAGENT_CHILD;
  delete process.env.PI_ONESHOT;
  try {
    pitasks(pi);
  } finally {
    if (prev !== undefined) process.env.PI_SUBAGENT_CHILD = prev;
    if (prevOneshot !== undefined) process.env.PI_ONESHOT = prevOneshot;
  }
  return {
    pi,
    captured,
    fire: (channel: string, data?: unknown) => {
      for (const h of [...(listeners.get(channel) ?? [])]) h(data);
    },
  };
}

function tasksPayload(captured: Captured): any[] {
  const last = [...captured.events].reverse().find((e) => e.channel === "pidash:tasks-list");
  assert.ok(last, "pidash:tasks-list emitted");
  return (last.data as any).tasks;
}

describe("pitasks pidash bridge", () => {
  let env: ReturnType<typeof bootPitasks>;

  beforeEach(() => { env = bootPitasks(); });

  it("browser completion publishes one owner follow-up with a user actor", () => {
    const task = taskStore.create("browser owner step", "", { type: "local", origin: "user", session: "", project: "" }, undefined, undefined, "user");
    const messages: any[] = [];
    env.pi.sendMessage = (message: any, options: any) => messages.push({ message, options });
    env.fire("pidash:task-op", { op: "complete", taskId: task.id });
    env.fire("pidash:task-op", { op: "complete", taskId: task.id });
    assert.equal(taskStore.get(task.id)?.completedBy, "user");
    assert.equal(messages.length, 1);
    assert.equal(messages[0].message.customType, "task-completed-by-user");
    assert.equal(messages[0].message.details.taskId, task.id);
    assert.ok(messages[0].message.content.includes(task.subject));
    assert.deepEqual(messages[0].options, { triggerTurn: true, deliverAs: "followUp" });
  });

  it("browser completion of an agent task does not send an owner notice", () => {
    const task = createTask("agent step", "");
    const messages: unknown[] = [];
    env.pi.sendMessage = (message: unknown) => messages.push(message);
    env.fire("pidash:task-op", { op: "complete", taskId: task.id });
    assert.equal(taskStore.get(task.id)?.completedBy, "user");
    assert.deepEqual(messages, []);
  });

  it("browser completion stays completed after a failed notice without retry", () => {
    const task = taskStore.create("browser owner step", "", { type: "local", origin: "user", session: "", project: "" }, undefined, undefined, "user");
    let submissions = 0;
    env.pi.sendMessage = () => { submissions++; throw new Error("private submission text"); };
    env.fire("pidash:task-op", { op: "complete", taskId: task.id });
    env.fire("pidash:task-op", { op: "complete", taskId: task.id });
    assert.equal(submissions, 1);
    assert.equal(taskStore.get(task.id)?.status, "completed");
    assert.equal(tasksPayload(env.captured).find(t => t.id === task.id)?.completedBy, "user");
  });

  it("zero-arg /tasks has no argument completions and renders plain text without UI", async () => {
    const task = createTask("headless step", "");
    const notices: string[] = [];
    const cmd = env.captured.commands.get("tasks");
    assert.equal(cmd.getArgumentCompletions, undefined);
    await cmd.handler("", { hasUI: false, ui: { notify: (message: string) => notices.push(message) } });
    assert.match(notices[0] ?? "", new RegExp(`#${task.id}.*headless step`));
  });

  it("autoCompleteTask and autoMarkInProgress leave the live owner's task untouched", async () => {
    const task = taskStore.create("owner step", "", { type: "local", origin: "user", session: "", project: "" }, undefined, undefined, "user");
    for (const transition of [autoCompleteTask, autoMarkInProgress]) {
      assert.equal(await transition(task.id, process.cwd()), false, transition.name);
    }
    assert.equal(taskStore.get(task.id)?.status, "pending");
  });

  it("tasks-list-request responds with the live store and agent-driven store changes broadcast without a request", () => {
    env.fire("pidash:tasks-list-request");
    assert.equal(tasksPayload(env.captured).length, 0);
    // The exported module-level API mutates the same live store the bridge reads.
    createTask("Agent task", "created via exported API");
    const tasks = tasksPayload(env.captured);
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].subject, "Agent task");
  });

  it("task-op create/start/complete/delete/clear-completed transition status and broadcast; unknown ops are ignored", () => {
    env.fire("pidash:task-op", { op: "create", subject: "Lifecycle", description: "via pidash" });
    let tasks = tasksPayload(env.captured);
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].status, "pending");
    const id = tasks[0].id;

    env.fire("pidash:task-op", { op: "start", taskId: id });
    assert.equal(tasksPayload(env.captured).find((t: any) => t.id === id).status, "in_progress");
    env.fire("pidash:task-op", { op: "complete", taskId: id });
    assert.equal(tasksPayload(env.captured).find((t: any) => t.id === id).status, "completed");

    env.fire("pidash:task-op", { op: "create", subject: "Doomed" });
    const doomed = tasksPayload(env.captured).find((t: any) => t.subject === "Doomed").id;
    env.fire("pidash:task-op", { op: "delete", taskId: doomed });
    assert.equal(tasksPayload(env.captured).find((t: any) => t.id === doomed), undefined);

    env.fire("pidash:task-op", { op: "clear-completed" });
    assert.equal(tasksPayload(env.captured).find((t: any) => t.id === id), undefined);

    env.fire("pidash:task-op", { op: "explode" });
    env.fire("pidash:tasks-list-request");
    assert.equal(tasksPayload(env.captured).length, 0);
  });

  it("task-op create persists subject, description, and user assignee when specified", () => {
    env.fire("pidash:task-op", {
      op: "create",
      subject: "Owner approval",
      description: "Check staging",
      assignee: "user",
    });
    const tasks = tasksPayload(env.captured);
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].assignee, "user");
    assert.equal(tasks[0].description, "Check staging");
  });

  it("task-op complete includes completionNote in the user follow-up notice", () => {
    const task = taskStore.create(
      "Review staging build",
      "Check console logs",
      { type: "local", origin: "user", session: "", project: "" },
      undefined,
      undefined,
      "user",
    );
    const messages: any[] = [];
    env.pi.sendMessage = (message: any, options: any) => messages.push({ message, options });
    env.fire("pidash:task-op", {
      op: "complete",
      taskId: task.id,
      completionNote: "Verified clean on staging",
    });
    assert.equal(taskStore.get(task.id)?.completionNote, "Verified clean on staging");
    assert.equal(messages.length, 1);
    assert.ok(messages[0].message.content.includes("Verified clean on staging"));
    assert.equal(messages[0].message.details.note, "Verified clean on staging");
  });

  it("task-op complete emits correlated failure results for missing tasks and thrown store errors", () => {
    env.fire("pidash:task-op", { op: "complete", taskId: "999", requestId: "req-missing-999" });
    const missing = [...env.captured.events].reverse().find((e) => e.channel === "pidash:task-op-result");
    assert.ok(missing, "pidash:task-op-result emitted");
    assert.equal((missing!.data as any).requestId, "req-missing-999");
    assert.equal((missing!.data as any).ok, false);

    const task = taskStore.create(
      "Deploy release",
      "Verify rollout",
      { type: "local", origin: "user", session: "", project: "" },
      undefined,
      undefined,
      "user",
    );
    const origUpdate = taskStore.update.bind(taskStore);
    taskStore.update = () => {
      throw new Error("store write failed");
    };
    try {
      env.fire("pidash:task-op", { op: "complete", taskId: task.id, requestId: "req-throw-1" });
    } finally {
      taskStore.update = origUpdate;
    }
    const thrown = [...env.captured.events].reverse().find((e) => e.channel === "pidash:task-op-result");
    assert.ok(thrown, "pidash:task-op-result emitted");
    assert.deepEqual(thrown!.data, {
      requestId: "req-throw-1",
      op: "complete",
      taskId: task.id,
      ok: false,
      error: "store write failed",
    });
  });
});
