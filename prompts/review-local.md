---
description: Review uncommitted changes or changes compared to a branch
argument-hint: "[base branch]"
---

## Raw Arguments

```text
$ARGUMENTS
```

# Local Code Review Command

- `/review-local` reviews all uncommitted changes (staged and unstaged)
- `/review-local main` reviews the changes of the current branch compared to `main` (or any other branch)

## 1. Check the diff

Choose `<OPTIONS>`: `--uncommitted` without an argument, else `--committed --base "<raw arguments>"`.
Run `git status --short` without an argument, else `git diff --stat "<raw arguments>"...HEAD`. If it is empty, say so and stop; if it fails, report the
error and stop. The reviewers read the diff themselves.

## 2. Review

In the same turn create the tasks with one `TaskBulkCreate`: the five reviews and `Merge findings` with `blockedBy: ["+1", "+2", "+3", "+4", "+5"]`.
Then tell the user in one line what is reviewed, and in the same reply spawn all five reviewers with one `subagent` call:

```text
subagent(tasks=[
  {agent: "code-reviewer-quality", name: "Review Quality", taskId: "<id>", cwd: "<project>", task: "<TASK>"},
  {agent: "code-reviewer-guidelines", name: "Review Guidelines", …},
  {agent: "code-reviewer-security", name: "Review Security", …},
  {agent: "code-reviewer-docs", name: "Review Docs", …},
  {agent: "code-reviewer-spec", name: "Review Spec", …}
], endTurn: true)
```

`<TASK>` is the same short text for all five; their own instructions hold the rest. Never copy the diff into it:

```text
Review the local changes. Options for the review brief: <OPTIONS>
```

The turn ends with this call. If you get another one because a spawn failed, report it and stop. Do not poll.

## 3. Present the result

Start only when **all five** reviewers reported. Merge findings about the same problem and show them grouped by severity:
**Critical** (must fix), **Warnings** (should fix), **Suggestions** (nice to have). Then delete the tasks of this review.
