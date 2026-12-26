---
description: Review a GitHub PR and post inline comments on selected findings
argument-hint: "[PR number or URL]"
---

## Raw Arguments

```text
$ARGUMENTS
```

# GitHub PR Review Command

Reviews a GitHub PR and posts inline review comments on the findings the user selects.

`/pr-review` reviews the PR of the current branch, `/pr-review 123` PR #123, `/pr-review <PR URL>` any PR.

Two commands do all the bookkeeping. You judge, merge and ask; do not repeat their work by hand (no own clone, comment fetch, posting or storing).

## 1. Prepare

```bash
uvx myk-pi-tools@latest pr prepare-review <raw arguments, or nothing>
```

It clones the PR, reads all comments and our review history, and prints `REVIEW_DIR`, `CONTEXT` (one file for all reviewers), `SESSION`, and, when there are any:

- `E1…`: earlier comments of ours that need your verdict (step 3).
- `R1…`: earlier comments of ours that nobody handled. They are repeated without your help.
- `Q1…`: questions to the user.

On an error, report it and stop.

## 2. Review

Leave the diff to the reviewers; open only the code that an `E…` comment names. In the same turn create the tasks: one `TaskBulkCreate` for the five
reviews, then one task `Merge, choose and publish` that is `blockedBy` all five (their ids are known only after the first call).
Then spawn all five reviewers with one `subagent` call:

```text
subagent(tasks=[
  {agent: "code-reviewer-quality", name: "Review Quality", taskId: "<id>", cwd: "<REVIEW_DIR>", task: "<TASK>"},
  {agent: "code-reviewer-guidelines", name: "Review Guidelines", …},
  {agent: "code-reviewer-security", name: "Review Security", …},
  {agent: "code-reviewer-docs", name: "Review Docs", …},
  {agent: "code-reviewer-spec", name: "Review Spec", …}
])
```

`<TASK>` is the same short text for all five; their own instructions hold the rest:

```text
Review this PR: git diff origin/<base>...HEAD. First read <CONTEXT>: it lists the learned preferences, our earlier findings and the comments of others.
It replaces the "Review History" and "Learned Review Preferences" steps, so do not run those.
```

If a spawn failed, report it and stop. Otherwise give the verdicts of step 3 and end your turn. Do not poll.

## 3. Verdicts on `E…` comments

Look at the code of each `E…` in `REVIEW_DIR` and choose:

| Verdict | When |
| --- | --- |
| `fixed` | The code changed and the fix is correct |
| `accepted` | The code did not change, and the author's answer is a valid reason |
| `bad_fix` | The code changed, but the fix is wrong or incomplete |
| `no_fix` | The code did not change, and the answer is missing or not valid |

`bad_fix` and `no_fix` need a note that says what is still wrong; the comment is raised again with it.

## 4. Merge

Start only when **all five** reviewers reported. Then:

1. Merge findings about the same problem.
2. Drop a finding that repeats an open comment or an unchanged resolved comment listed in `CONTEXT`. Match by file and meaning, not by line number.
3. A finding that repeats one of our `skipped` findings stays in the list, marked `Skipped before: <reason>`, and is not posted unless the user picks it.

## 5. Let the user choose

Without findings and questions, go to step 6. Otherwise print, grouped by severity (`CRITICAL`, `WARNING`, `SUGGESTION`):

- one line with the number of earlier comments that are raised again,
- the questions `Q1…` with a suggested, ready-to-post answer that names the code it speaks about,
- the numbered findings with file, line, description and suggestion.

Then call `ask_user` once: `<N> findings — how do you want to decide?` with `Post all`, `Skip all`, `Decide one by one` (typed numbers such as `3,7` work too).

- **Questions:** ask for each one whether to send the answer (`Approve`, `Edit`, `Skip`).
- **One by one:** per finding `ask_user` with `Post`, `Skip`, `Skip + reason`, `Show more context`, `Stop here`. `Stop here` skips the rest.
- **Skipped findings** (bulk choice or `Stop here`): ask once, as normal chat text, why, for all or per number, and end your turn. No reason is fine too.

## 6. Publish

Write the decisions to `decisions.json` next to `SESSION`:

```json
{
  "findings": [
    {"path": "src/a.py", "line": 42, "severity": "WARNING", "title": "Short title", "body": "What is wrong and how to fix it", "post": true},
    {"path": "src/b.py", "line": 7, "severity": "SUGGESTION", "title": "Short title", "body": "…", "post": false, "skip_reason": "Clear technical reason"}
  ],
  "verdicts": {"E1": {"verdict": "bad_fix", "note": "The empty list is still not handled"}},
  "answers": {"Q1": "The answer to send", "Q2": null},
  "preferences": ["Do not flag <type of finding> — <reason>"]
}
```

- `findings` holds **all** findings, posted or not. `skip_reason` is the user's reason in clear technical words.
- `preferences` holds only reasons that apply to the whole project; later reviews will not raise such findings.

```bash
uvx myk-pi-tools@latest pr publish-review <SESSION> <decisions.json>
```

It posts one review, answers and closes comments, stores everything for the next review and removes the clone. When it reports an error, fix the
decisions file if it says so, and run the same command again: it repeats only what is not done yet.

Show the user its summary and delete the tasks of this review.
