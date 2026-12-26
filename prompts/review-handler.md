---
description: Process ALL review sources (human, Qodo, CodeRabbit) from current PR
argument-hint: "[review-url] [--autorabbit] [--autoqodo] [--no-wait-rate-limit]"
---

## Raw Arguments

```text
$ARGUMENTS
```

# GitHub Review Handler

Handles the review comments of all sources on the PR of the current branch: fix or decline each one, push, answer.

`--autorabbit`, `--autoqodo` and `--no-wait-rate-limit` are flags of this command. Never pass them to `myk-pi-tools`. What remains is `<args>`: empty,
or a PR or review URL. With `--autorabbit` or `--autoqodo`, go straight to [Auto mode](#auto-mode).

`PROJECT_TMP_DIR` is `getProjectTmpDir(cwd)`. For several PRs, use one worktree per PR under `.worktrees/`; never switch branches in the main checkout.

## Reviewers are not maintainers

Qodo and CodeRabbit give advice on bugs, regressions and gaps **within the design of the PR**. When a comment asks to change intended behavior, to
remove requested functionality or to leave the scope of the issue, never implement it silently. Either:

- decline it with status `skipped`; the reply names the requirement (`#<N>`, `PR #<N>`, a GitHub URL, or the explicit user requirement) and says that
  the comment contradicts it. This needs no approval. Or
- when it shows a real risk that may justify a change of the requirement, ask the user with `ask_user`, in auto mode too. Where `ask_user` is not
  available, keep the intended behavior, decline, and tell the parent session about the tradeoff.

## 1. Collect

```bash
uvx myk-pi-tools@latest reviews fetch --brief --output-dir ${PROJECT_TMP_DIR} <args>
```

It prints the path of the JSON file and one table per source, numbered over all sources.

Show the tables as they are, auto-skipped items included, with the options: `yes`/`no` per number (`no` with a reason), `all`,
`skip human|qodo|coderabbit|ai` with a reason. Collect **all** decisions in one `ask_user` call. Ask again only for a missing reason.

## 2. Fix

```bash
uvx myk-pi-tools@latest reviews show <json-path>
```

It prints every open finding in full: text, references, suggested fix, replies. Do not write scripts to read the JSON file.

- Give a specialist the finding as printed, never a summary.
- Fix all parts of a finding: secondary requests, replies that change it, and other places it names (`Also applies to: X-Y`).
- Use a suggested diff as it is, if it keeps the intended behavior.
- `Answer of Qodo to our last reply`: when Qodo accepted, answer that. When it objects, our last fix failed: make a **different** fix, never repeat the
  same answer.
- An approved finding is fixed, not skipped. If you disagree with it, ask the user first; "too much work", "unlikely" and "by design" are no reasons.
- When the finding shows that the text of the issue is wrong, and not the code: ask the user, update the issue (`gh issue edit`), and answer with `skipped`
  and the issue number.

Then check each fixed finding against the actual file: every part done, the old code gone. If an approved finding is not fixed, tell the user.

## 3. Test, commit, push

All tests must pass, also those that failed before. Commit as a **new** commit; never amend or force-push, it breaks the re-review. Ask the user before
commit and push, except in auto mode. Push before you answer.

## 4. Answer

One call answers everything, one line per answer, with the numbers of step 1 or 2:

```bash
uvx myk-pi-tools@latest reviews address --json <json-path> --replies - <<'EOF'
1,3-5|Fixed in abc1234: the retry now backs off
2 skipped|Contradicts #42, which asks for LAN access
6 not_addressed|The fix needs the new API of the next release
EOF
```

- No status means `addressed`: the **code was changed**. `skipped`: declined, with the reason. `not_addressed`: approved, but the fix failed.
- Say what was done or why not, with commit, issue or requirement. "Already addressed" and "not applicable" are rejected.
- The command posts, resolves and stores. When it fails, nothing is lost: correct the lines it names and run it again. Never edit or delete the JSON file.
  It is removed when every finding is answered.

## Auto mode

`--autorabbit` and `--autoqodo` approve all findings of that reviewer. Except for the cases above, ask nothing and run until the end conditions hold.
Comments of people stay open for them; `actionable.human` in a result counts them.

Start one poll per flag, all in the same turn, with `background_command` (`runtime` codemode namespace), then **end your turn**. The result arrives as a
message. Never start an agent for it, sleep, or report "still waiting".

```text
background_command({ name: "poll <source>", command: "uvx myk-pi-tools@latest reviews poll --brief --output-dir ${PROJECT_TMP_DIR} --source <coderabbit|qodo> <args>" })
```

With `--no-wait-rate-limit`, add `--exit-on-rate-limit` to the `coderabbit` poll.

**`"approved": false`:** handle **all** findings of the result in one round: steps 2 to 4 with its `json_path`, which has only this reviewer's findings.
In `qodo_cleanup_response`, treat every item as a finding: "fixed" needs nothing, "still open" needs a code change. When it is unclear, run
`uvx myk-pi-tools@latest reviews ask-qodo "<question>"`. Then start that poll again; the other one keeps running.

**`"approved": true`:** with one flag, finish. With both flags, go on until the other reviewer approved too. When Qodo approved and CodeRabbit is
rate-limited or still running, run this and do what `next` says:

```bash
uvx myk-pi-tools@latest reviews waiver --output-dir ${PROJECT_TMP_DIR} <args>
```

- `exit`: stop a CodeRabbit poll that still runs with `subagent(asyncKill=<id>)`, finish, and say that CodeRabbit was rate-limited at `head_sha` and waived.
- `fix-coderabbit-findings`: steps 2 to 4 with `json_path`, then start `--source qodo` again, and a CodeRabbit poll that still ran (stop it first).
- `poll-qodo`: start `--source qodo` again.
- `wait-for-coderabbit`: keep waiting for its poll. If that has already ended, run the command once more after 5 minutes; still not waived: finish with an explicit
  failure that names every entry of `failed`.

**`"rate_limited": true`:** never start the CodeRabbit poll again. With `--autorabbit` only, finish and name the rate limit and `wait_seconds`. With both
flags, go on with Qodo; if it has already approved, run the waiver command.

**Finish** only as described here, or when the user says stop. A failed command is no reason: wait 5 minutes and start the poll again. At the end show
**only** the output of `uvx myk-pi-tools@latest reviews outcome <pr_number>`, plus:

- the rate limit or failure named above, and the number of open comments of people
- if `qodo_cli_state` has `approved: true`, `review_complete: false` and a `status` other than `completed`: Qodo approved without a complete review run. If its
  `approved` is `false`, do not say that Qodo approved.

## Qodo review sessions

When you work with `qodo pr-review-session` directly, store each finished round **after** `mark-implemented`:

```bash
uvx myk-pi-tools@latest reviews store-session <pr-url>
```
