# Automating Code Reviews

Use the review loop when you want Pi to fetch PR feedback, apply fixes, reply to review comments, and keep re-checking until your AI reviewers approve. This is the fastest way to turn Qodo and CodeRabbit feedback into working code without hand-copying comments between GitHub and your editor.

## Reviewers Are Reviewers — Not Maintainers

Qodo and CodeRabbit are reviewers, not maintainers. Their comments are advisory feedback on bugs, regressions, edge cases, and hygiene within the PR's stated design — never authority to steer the PR in a different direction, alter intended functionality, or override explicit user or maintainer requirements.

> [!IMPORTANT]
> In both interactive and auto modes, Pi never silently implements a reviewer comment that changes intended user-facing behavior, narrows requested functionality, or redirects the PR away from its stated scope. It either declines the suggestion with `--set skipped` and technical rationale citing the issue or PR requirement, or escalates to you via `ask_user` when the finding raises a genuine risk worth reconsidering. Preserving maintainer intent always overrides silent auto-fixes — a user-configured LAN daemon, for example, is never silently restricted to localhost because a reviewer flagged LAN access.

## Prerequisites

- A GitHub pull request already opened for your current branch
- Qodo and/or CodeRabbit enabled on that repository
- A Pi session running in the repo
- `uv` (provides `uvx` for `uvx myk-pi-tools@latest`) and `gh` available in your environment

## Quick Example

```bash
/review-handler --autorabbit --autoqodo
```

Run this inside Pi to start the automatic loop for the current PR. It watches both AI review sources, fixes actionable findings, posts replies, pushes follow-up commits, and keeps polling until approval or until you stop it.

## Step-by-Step

1. **Choose the review mode**

   Use the command that matches how much automation you want:

   | Goal | Command |
   |---|---|
   | Auto-fix CodeRabbit comments | `/review-handler --autorabbit` |
   | Auto-fix CodeRabbit without waiting out rate limits | `/review-handler --autorabbit --no-wait-rate-limit` |
   | Auto-fix Qodo comments | `/review-handler --autoqodo` |
   | Auto-fix both AI reviewers | `/review-handler --autorabbit --autoqodo` |
   | Auto-fix both AI reviewers without waiting out CodeRabbit rate limits | `/review-handler --autorabbit --autoqodo --no-wait-rate-limit` |
   | Review all sources manually | `/review-handler` |

2. **Start with the simplest working flow**

   If you want a hands-off loop, start with both AI reviewers enabled:

   ```bash
   /review-handler --autorabbit --autoqodo
   ```

   In auto mode, Pi skips the manual approval table and goes straight into fetch → fix → test → commit → push → reply → poll.

3. **Let Pi process the current round of comments**

   In auto mode, the handler works from the current PR and processes:
   - CodeRabbit comments
   - Qodo findings
   - follow-up reviewer pushback on earlier fixes

   The loop keeps running until one of these happens:
   - the reviewer approves the PR (`"approved": true` from `reviews poll`)
   - you explicitly stop it (`Ctrl+C`, or `stop` / `exit` / `done` / `quit`)

   Each poll is a background command, not an LLM agent, so waiting costs no tokens. It sleeps 300s between checks and can run for 30+ minutes. With the `qodo` CLI installed, the Qodo poll waits until the newest commit is reviewed, so it does not return findings that your last push already fixed. When a Qodo review crashes ("Sorry, something went wrong"), the poll asks for a new one with `/agentic_review`, at most once every 30 minutes.

   > **Tip:** The loop can run for a long time while waiting for new bot comments. See [Running Background Agents and Scheduled Tasks](async-agents-and-cron.html) for details on monitoring long-running background work.

4. **Use manual mode when humans are involved**

   If you run:

   ```bash
   /review-handler
   ```

   Pi fetches human, Qodo, and CodeRabbit items and presents them for review. This is the better choice when you want to approve, skip, or explain items one by one before Pi makes changes.

5. **Handle one reviewer at a time when needed**

   If one bot is noisy or blocked, run only the other source first:

   ```bash
   /review-handler --autorabbit
   ```

   ```bash
   /review-handler --autoqodo
   ```

   This is useful when you want a smaller fix cycle before bringing both reviewers back in.

6. **Let the loop re-check after each push**

   After Pi fixes comments and pushes a follow-up commit, it starts the poll for that source again. With both flags on, it runs two polls in parallel and processes whichever returns first. For Qodo, that includes follow-up responses on sticky findings and a `qodo_cleanup_response` block whose items must all be addressed; for CodeRabbit, it includes re-triggered review cycles after cooldowns or pauses.

7. **Check progress without disturbing the loop**

   ```bash
   /review-handler-status
   ```

   This is a separate prompt that reports the live status of running `review-handler` agents. Use it instead of interrupting a running loop.

## Advanced Usage

### Review with the CLI instead of the slash command

Use the CLI flow when you want to script review automation outside the interactive handler:

```bash
uvx myk-pi-tools@latest reviews fetch --output-dir .pi/tmp/
```

```bash
uvx myk-pi-tools@latest reviews poll --source qodo --output-dir .pi/tmp/
```

```bash
uvx myk-pi-tools@latest reviews post .pi/tmp/pr-42-reviews.json
```

```bash
uvx myk-pi-tools@latest reviews store .pi/tmp/pr-42-reviews.json
```

Two more subcommands exist for staging review comments before they are posted:

```bash
uvx myk-pi-tools@latest reviews pending-fetch "https://github.com/owner/repo/pull/123" --output-dir .pi/tmp/
uvx myk-pi-tools@latest reviews pending-update .pi/tmp/owner-repo-123-pending-review.json --submit
```

Use this flow when you need custom wrappers, CI experiments, or one-off tooling. See [myk_pi_tools CLI Reference](cli-reference.html) for details.

### Apply replies with `reviews address`

When you already have a fetched reviews JSON and a set of decisions, `reviews address` applies them, posts, and stores in one step — no hand-written JSON editing:

```bash
uvx myk-pi-tools@latest reviews show .pi/tmp/pr-42-reviews.json
uvx myk-pi-tools@latest reviews address --json .pi/tmp/pr-42-reviews.json --replies - <<'EOF'
1,3-5|Fixed the boundary check in abc1234
2 skipped|Contradicts #42, which asks for LAN access
EOF
```

`reviews show` prints every open finding in full with its number. Each line of the replies names one or more numbers, an optional status
(`addressed` when left out) and the reply. `--replies` also takes a file, and lines can name a place (`src/parser.py:42|…`) or every pending finding (`*|…`).

Matched findings get the reply and the status. Thread and sticky duplicates for the same finding are collapsed, the command then runs the same `reviews post` + `reviews store` flow as the loop, and it prints a one-line digest per finding instead of the raw JSON. Without `--json`, the newest `pr-<N>-reviews.json` in `.pi/tmp/` is used. This is the command review-handler loops use instead of writing bespoke parse scripts each cycle.

> **Note:** `reviews status` requires `--output-dir`; without `--pr` it auto-detects the PR from the current branch and otherwise lists the PRs in the local reviews database.

> **Warning:** `--autorabbit`, `--autoqodo`, and `--no-wait-rate-limit` are slash-command flags for `/review-handler`. They are not CLI flags for `uvx myk-pi-tools@latest reviews ...`.

### Ask Qodo follow-up questions

If Qodo keeps objecting and you need a more specific answer, ask it directly from the current PR context:

```bash
uvx myk-pi-tools@latest reviews ask-qodo "What edge cases are missing?"
```

This is especially useful when a finding is still actionable but the fix direction is unclear.

### Generate a review status report

To inspect the current PR’s accumulated review history and produce an HTML report:

```bash
uvx myk-pi-tools@latest reviews status --output-dir .pi/reports/
```

Use this when you want a durable summary across multiple review cycles instead of only the latest comment thread state.

### Run multiple PR review loops safely

If you need to automate reviews for more than one PR at the same time, use separate worktrees instead of switching branches in place. Keep the worktrees inside the repository (`.worktrees/`) so they inherit the same project settings and `.gitignore` rules:

```bash
git worktree add .worktrees/pr-42 origin/fix/issue-42
git worktree add .worktrees/pr-43 origin/feat/issue-43
```

Then run `/review-handler` from each worktree independently. This avoids cross-contaminating parallel review sessions.

### Understand what ends the auto loop

Auto mode exits only on these conditions (`prompts/review-handler.md`, Auto mode):

1. Every auto-approved reviewer returns `"approved": true` from `reviews poll`. With both reviewers on, a rate-limited CodeRabbit is left out when
   `reviews waiver` allows it: Qodo approved the current commit, there is no open CodeRabbit finding and no open thread of a bot, CodeRabbit is
   rate-limited on this commit, and GitHub does not block the merge.
2. Standalone `--autorabbit --no-wait-rate-limit` receives `"rate_limited": true` from `reviews poll --source coderabbit --exit-on-rate-limit`.
3. Dual-mode `--autorabbit --autoqodo --no-wait-rate-limit` exits with an explicit non-waived failure when CodeRabbit retired on rate limit and a non-recoverable waiver
   check fails at current HEAD.
4. You explicitly stop it — `Ctrl+C`, or sending `stop`, `exit`, `done`, or `quit`.

A failing command, a reviewer that stays quiet, or "all comments addressed" are **not** exit conditions. The handler logs the error, waits five minutes, and retries.

> **Note:** `review_loop_max_cycles` is a different mechanism. It caps the *commit gate* in `extensions/orchestrator/pi-config-review-state.ts` (default `3`, range `1`–`10`, env `PI_REVIEW_LOOP_MAX_CYCLES`) — when the cap is reached with no reviewers pending, commits are allowed through instead of blocking. It does not bound the `/review-handler` poll loop. See [Configuration & Settings](configuration.html).

## Troubleshooting

- **CodeRabbit is rate-limited:** run:
  ```bash
  /coderabbit-rate-limit
  ```
  This waits out the cooldown and re-triggers the review on the current PR. If you do not want to wait out the cooldown, pass `--no-wait-rate-limit` to `/review-handler
  --autorabbit` or `/review-handler --autorabbit --autoqodo` (which passes `--exit-on-rate-limit` to `uvx myk-pi-tools@latest reviews poll --source coderabbit`). In standalone mode, it
  exits cleanly when rate-limited; in dual mode, CodeRabbit exits early while `--source qodo` continues and exits cleanly once Qodo approves at exact HEAD with zero open
  threads and GitHub is not `BLOCKED` (if you omit `--no-wait-rate-limit` in dual mode, a sleeping rate-limited CodeRabbit poll is still waived and killed once those same
  checks pass).

- **CodeRabbit pauses after too many reviewed commits:** add this to `.coderabbit.yaml`:
  ```yaml
  reviews:
    auto_review:
      auto_pause_after_reviewed_commits: 0
  ```

- **Qodo keeps resurfacing the same finding:** ask a follow-up question with `uvx myk-pi-tools@latest reviews ask-qodo "..."`, then either change the code or clarify the requirement before rerunning the loop.

- **Commits are blocked even after fixes:** your review loop may still be failing tests or waiting on reviewer approval. Commit blocking comes from `extensions/orchestrator/pi-config-review-state.ts` and is capped by `review_loop_max_cycles` (default `3`, env `PI_REVIEW_LOOP_MAX_CYCLES`); it is independent of the `/review-handler` poll loop. See [Configuration & Settings](configuration.html) and [Implementing Command Guards](safety-enforcements.html).

- **You want a simpler first pass:** start with `/review-handler --autorabbit` or `/review-handler --autoqodo`, then enable both once the PR is stable.

## Related Pages

- [myk_pi_tools CLI Reference](cli-reference.html)
- [Built-in Workflow Commands](built-in-workflows.html)
- [Running Background Agents and Scheduled Tasks](async-agents-and-cron.html)
- [Using the Web Dashboard](using-the-web-dashboard.html)
- [Curating Project Memory](curating-project-memory.html)
