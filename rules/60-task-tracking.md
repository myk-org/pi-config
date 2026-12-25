# Task Tracking

Tasks are for the user to follow a longer job and for you to resume it. They are not work: never spend a turn only on tasks.

- **Use tasks** when the job has 3+ separate steps, several issues or PRs, or steps that wait for something. **No tasks** for a question, an investigation, or a
  small change with its test and docs.
- **Plan once:** one `TaskBulkCreate` with every step (`tools.TaskBulkCreate({ ... })` in the `tasks` `codemode` namespace), together with your first real call. Use
  `TaskCreate` only for a step you find later. For several issues, use one task per stage per issue (`#<n>: <stage>`) with `blockedBy`.
- **Update together with real work:** send `TaskUpdate` (`in_progress`, `completed`, `deleted`) in the same turn as the next real tool call. Several updates go in
  one turn. Before your final answer, close or delete what is finished or obsolete.
- An async agent completes the task of its `taskId` when it succeeds (not with `fireAndForget`). Give it the id of a task that ends with that agent, never of a
  whole stage. Work without a task: `taskId: "-1"`.
- Status reports come from `TaskList`, not from memory.

## Tasks for the User (`assignee: "user"`)

Create one `assignee: "user"` task per owner action (merge, live UI check, approval) instead of writing "you need to do X" in prose:

- Never assign what an agent can do; never start, edit, or complete a `[you]` task on the owner's behalf.
- Delete a still-`pending` `[you]` task only when it was created in error or is verified done outside (for example GitHub reports the PR `MERGED`) and no close
  note is awaited. Never delete `in_progress` or `completed` `[you]` tasks.
- When closed, act on the owner's note without re-asking.
