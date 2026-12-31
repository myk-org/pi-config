import assert from "node:assert/strict";
import { it } from "node:test";
import pitasks, { taskStore, updateTask } from "../../../extensions/pitasks/index.js";
import { TaskStore } from "../../../extensions/pitasks/task-store.js";
import { tasksOverlayDeps } from "../../../extensions/pitasks/tasks-view.js";
import { registerTaskTools } from "../../../extensions/pitasks/task-tools.js";
import { useSupportedPiVersion } from "../helpers/pi-version-env.js";

useSupportedPiVersion();

const creator = { type: "local" as const, origin: "user", session: "", project: "" };

it("clears reopened outcomes and preserves user completedBy across repeated completion", () => {
 const store = new TaskStore();
 const t = store.create("step", "", creator);
 store.update(t.id, { status: "completed", completedBy: "user", completionNote: "old" });
 for (const bulk of [false, true]) {
  if (bulk) store.updateTasks([{ id: t.id, fields: { status: "pending" } }]);
  else store.update(t.id, { status: "pending" });
  assert.equal(store.get(t.id)?.completedBy, undefined);
  assert.equal(store.get(t.id)?.completionNote, undefined);
  tasksOverlayDeps(store).completeTask(t.id, { by: "user" });
  assert.equal(store.get(t.id)?.completionNote, undefined);

  store.update(t.id, { status: "completed", completedBy: "user", completionNote: "owner closed" });
  if (bulk) store.updateTasks([{ id: t.id, fields: { status: "completed" } }]);
  else store.update(t.id, { status: "completed" });
  assert.equal(store.get(t.id)?.completedBy, "user");
  assert.equal(store.get(t.id)?.completionNote, "owner closed");
 }
});

it("records the manual actor without notifying for agent assignments, and notifies only once for repeated manual completion", () => {
 const store = new TaskStore();
 const agentTask = store.create("agent step", "", creator);
 const ownerTask = store.create("owner step", "", creator, undefined, undefined, "user");
 const notices: unknown[] = [];
 const agentDeps = tasksOverlayDeps(store, undefined, t => notices.push(t));
 const ownerDeps = tasksOverlayDeps(store, undefined, t => notices.push(t));
 agentDeps.completeTask(agentTask.id, { by: "user" });
 assert.equal(store.get(agentTask.id)?.completedBy, "user");
 assert.deepEqual(notices, []);
 ownerDeps.completeTask(ownerTask.id, { by: "user" });
 ownerDeps.completeTask(ownerTask.id, { by: "user" });
 assert.equal(notices.length, 1);
});

function tools(store: TaskStore) {
 const registered: Record<string, any> = {};
 registerTaskTools({ registerTool: (t: any) => { registered[t.name] = t; } } as any, () => store,
  { update() {}, setActiveTask() {} } as any);
 return registered;
}

it("refuses TaskUpdate status transitions across reassignment and on user-assigned tasks", async () => {
 for (const status of ["in_progress", "completed"]) {
  for (const assignee of ["user", "llm"] as const) {
   const store = new TaskStore();
   const t = store.create("step", "", creator, undefined, undefined, assignee);
   await tools(store).TaskUpdate.execute("call", { taskId: t.id, status, assignee: assignee === "user" ? "llm" : "user" });
   assert.equal(store.get(t.id)?.status, "pending");
   assert.equal(store.get(t.id)?.assignee, assignee);
  }

  const store = new TaskStore();
  const t = store.create("merge PR", "", creator, undefined, undefined, "user");
  const result = await tools(store).TaskUpdate.execute("call", { taskId: t.id, status });
  assert.equal(store.get(t.id)?.status, "pending");
  assert.match(result.content[0].text, /only the user/);
 }
});

it("refuses bulk completion of a user task while updating agent tasks", async () => {
 const store = new TaskStore();
 const user = store.create("owner", "", creator, undefined, undefined, "user");
 const agent = store.create("agent", "", creator);
 const result = await tools(store).TaskBulkUpdate.execute("call", { updates: [user, agent].map(t => ({ taskId: t.id, status: "completed" })) });
 assert.equal(store.get(user.id)?.status, "pending");
 assert.equal(store.get(agent.id)?.status, "completed");
 assert.match(result.content[0].text, /only the user/);
});

it("refuses deleting, demoting, or reassigning in_progress or completed user-assigned tasks", async () => {
 const store = new TaskStore();
 const pendingUser = store.create("pending merge", "", creator, undefined, undefined, "user");
 const activeUser = store.create("active check", "", creator, undefined, undefined, "user");
 const doneUser = store.create("merged PR", "", creator, undefined, undefined, "user");
 store.update(activeUser.id, { status: "in_progress" });
 store.update(doneUser.id, { status: "completed", completedBy: "user", completionNote: "done" });

 const singleRes = await tools(store).TaskUpdate.execute("call", { taskId: activeUser.id, status: "deleted" });
 assert.match(singleRes.content[0].text, /cannot modify status or assignee of in_progress user-assigned task/);
 assert.ok(store.get(activeUser.id));

 const demoteRes = await tools(store).TaskUpdate.execute("call", { taskId: activeUser.id, status: "pending" });
 assert.match(demoteRes.content[0].text, /cannot modify status or assignee of in_progress user-assigned task/);
 assert.equal(store.get(activeUser.id)?.status, "in_progress");

 const reassignRes = await tools(store).TaskUpdate.execute("call", { taskId: doneUser.id, assignee: "llm" });
 assert.match(reassignRes.content[0].text, /cannot modify status or assignee of completed user-assigned task/);
 assert.equal(store.get(doneUser.id)?.assignee, "user");

 const bulkUpdRes = await tools(store).TaskBulkUpdate.execute("call", {
  updates: [
   { taskId: doneUser.id, status: "deleted" },
   { taskId: activeUser.id, status: "pending" },
  ],
 });
 assert.match(bulkUpdRes.content[0].text, /cannot modify status of completed user-assigned task/);
 assert.match(bulkUpdRes.content[0].text, /cannot modify status of in_progress user-assigned task/);
 assert.equal(store.get(doneUser.id)?.status, "completed");
 assert.equal(store.get(activeUser.id)?.status, "in_progress");

 const bulkDelRes = await tools(store).TaskBulkDelete.execute("call", {
  taskIds: [pendingUser.id, activeUser.id, doneUser.id],
 });
 assert.equal(store.get(pendingUser.id), undefined);
 assert.ok(store.get(activeUser.id));
 assert.ok(store.get(doneUser.id));
 assert.match(bulkDelRes.content[0].text, /Deleted 1 task\(s\)/);
 assert.match(bulkDelRes.content[0].text, /Refused:/);
});

it("refuses exported updateTask status transitions across reassignment", async () => {
 const handlers = new Map<string, Function>();
 const subagent = process.env.PI_SUBAGENT_CHILD;
 const piTasks = process.env.PI_TASKS;
 delete process.env.PI_SUBAGENT_CHILD;
 process.env.PI_TASKS = "off";
 try {
  pitasks({ on(n: string, h: Function) { handlers.set(n, h); }, registerTool() {}, registerCommand() {}, events: { on() { return () => {}; }, emit() {} } } as any);
  await handlers.get("session_start")!({ reason: "new" }, { ui: { setWidget() {} }, sessionManager: { getSessionId: () => "guard-test" } });
  for (const status of ["in_progress", "completed"]) {
   for (const assignee of ["user", "llm"] as const) {
    const t = taskStore.create("step", "", creator, undefined, undefined, assignee);
    assert.throws(() => updateTask(t.id, { status, assignee: assignee === "user" ? "llm" : "user" }), /only the user/);
    assert.equal(taskStore.get(t.id)?.status, "pending");
    assert.equal(taskStore.get(t.id)?.assignee, assignee);
   }
  }
 } finally {
  handlers.get("session_shutdown")?.();
  if (subagent === undefined) delete process.env.PI_SUBAGENT_CHILD;
  else process.env.PI_SUBAGENT_CHILD = subagent;
  if (piTasks === undefined) delete process.env.PI_TASKS;
  else process.env.PI_TASKS = piTasks;
 }
});

it("lets tasks of one TaskBulkCreate call block each other", async () => {
 const store = new TaskStore();
 store.createTasks([{ subject: "earlier", description: "e", createdBy: { type: "local", origin: "system", session: "", project: "" } }]);
 const tool = tools(store).TaskBulkCreate;
 await tool.execute("call", {
  tasks: [
   { subject: "review a", description: "a" },
   { subject: "review b", description: "b" },
   { subject: "merge", description: "m", blockedBy: ["+1", "+2", "1"] },
  ],
 });
 assert.deepEqual(store.get("4")?.blockedBy, ["2", "3", "1"]);
 assert.deepEqual(store.get("2")?.blocks, ["4"]);
 // A wrong position must not leave half of the tasks behind.
 await assert.rejects(async () => tool.execute("call", { tasks: [{ subject: "x", description: "x", blockedBy: ["+2"] }] }), /must be an earlier task/);
 await assert.rejects(async () => tool.execute("call", { tasks: [{ subject: "x", description: "x", blockedBy: ["+1"] }] }), /must be an earlier task/);
 assert.equal(store.list().length, 4);
});
