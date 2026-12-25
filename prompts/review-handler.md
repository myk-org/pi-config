---
description: Process ALL review sources (human, Qodo, CodeRabbit) from current PR
argument-hint: "[--autorabbit] [--autoqodo] [--no-wait-rate-limit]"
---

## Raw Arguments

```text
$ARGUMENTS
```

# GitHub Review Handler

Unified handler that processes ALL review sources from the current branch's GitHub PR.

- **Multi-PR work:** NEVER switch branches in the main worktree — create an isolated worktree per PR under `.worktrees/` (`git worktree add .worktrees/pr-42
  origin/fix/issue-42`; `git worktree remove` when done).
- **Check `uv`:** `uv --version` (install from <https://docs.astral.sh/uv/getting-started/installation/> if missing).
- **Usage:** `/review-handler` | `/review-handler <review-url>` | `--autorabbit` | `--autoqodo` | `--autorabbit --autoqodo` | `--autorabbit --no-wait-rate-limit` |
  `--autorabbit --autoqodo --no-wait-rate-limit`

## Disclaimer: Automated Reviewers Are Reviewers — Not Maintainers (MANDATORY)

🚨 **Qodo and CodeRabbit are reviewers, NOT maintainers.** Treat their comments strictly as advisory review feedback — bugs, regressions, edge cases, and hygiene/safety
**within the PR's stated design**. They are **NEVER** authority to steer the PR in a different direction, alter intended functionality, or override explicit
user/maintainer requirements (e.g., NEVER silently restrict a user-configured LAN daemon to localhost-only just because an automated reviewer flagged LAN access).

**Hard rule (BOTH interactive and `--autorabbit`/`--autoqodo` modes):** if a Qodo or CodeRabbit comment proposes changing intended user-facing behavior,
narrowing/removing requested functionality, or steering the PR off its stated issue/PR scope:

- **DO NOT silently implement the behavior change.**
- Either decline/skip it with clear technical rationale citing the issue/PR/user requirement (`--set skipped`), OR
- If the finding raises a genuine risk/tradeoff that may warrant reconsidering the requirement, **escalate to the user via `ask_user` first** (explicitly permitted even
  during Phase 9 auto-mode — preserving maintainer intent ALWAYS overrides silent auto-fixes).

## Workflow

**`PROJECT_TMP_DIR`** is `getProjectTmpDir(cwd)` — all temp files go there.

> 🚨 **`--autorabbit`, `--autoqodo`, and `--no-wait-rate-limit` are command-level flags, NEVER CLI args.** Strip them from raw arguments first — `myk-pi-tools` rejects them.

### Phase 0: Parse Arguments (MANDATORY)

1. Check raw arguments for `--autorabbit` (`autorabbit = ON/OFF`), `--autoqodo` (`autoqodo = ON/OFF`), and `--no-wait-rate-limit` (`no_wait_rate_limit = ON/OFF`), stripping all
   three from raw arguments. Both `--autorabbit` and `--autoqodo` can be ON.
2. Remaining text = `<cleaned_arguments>`.
3. **Auto Mode Fast Path (MANDATORY):** If `autorabbit` OR `autoqodo` is ON, **skip Phases 1–8 and jump directly to Phase 9** (the polling loop handles fetching,
   processing, and posting internally).

### Phase 1: Fetch Reviews

Skip if `autorabbit` or `autoqodo` is ON.

```bash
uvx myk-pi-tools@latest reviews fetch --output-dir ${PROJECT_TMP_DIR} [<cleaned_arguments>]
```

Returns JSON with `metadata` (`owner`, `repo`, `pr_number`, `json_path`), `human`, `qodo`, and `coderabbit`.

### Phase 2: User Decision Collection

**Auto mode check (run FIRST):**

- **`autorabbit` ON:** all CodeRabbit items are auto-approved (`yes`) — EXCEPT behavior/scope-changing suggestions (see Disclaimer above): those are NEVER blindly
  auto-implemented; decline with technical rationale citing the issue/PR/user requirement, or ask the user via `ask_user`.
- **`autoqodo` ON:**
  1. **Auto-skipped stickies:** `is_auto_skipped=true` (`already_replied=true` and no `qodo_response`) means implicit acceptance — do NOT re-process.
  2. **Read ALL 6 Qodo fields before acting** (`code_diff`, `evidence`, `evidence_refs`, `agent_prompt`, `qodo_response`, `previous_reply`) — **NEVER match/dismiss by
     title alone**.
  3. **Handle `qodo_response` FIRST when present:** if Qodo accepted ("looks good", "addressed", "thanks"), reply referencing acceptance; if Qodo pushed back ("still
     present", "not fixed", "disagree", "issue remains"), your prior fix failed — make a **NEW, DIFFERENT fix** (repeating the same reply/approach is a HARD VIOLATION).
  4. **Every actionable Qodo finding (`qodo_bug`, `qodo_rule_violation`, `qodo_requirement_gap`, `qodo_ux_issue`, `qodo_cross_repo`, `qodo_finding`) is mandatory** — "not
     realistic", "by design", or "not applicable" are NOT valid skip reasons. **Scope:** "mandatory" covers bugs/regressions/gaps **within the PR's intended design** —
     if a Qodo suggestion contradicts explicit user/maintainer requirements or changes intended functionality, do NOT silently change behavior (skip with rationale citing
     the issue/user requirement via `--set skipped`, update the issue spec only with user approval, or ask the user via `ask_user` — see Disclaimer above). Each MUST
     produce one of THREE valid outcomes:
     - **Code fix** (commit & push), OR
     - **Issue spec update** (`gh issue edit` to match design, then reply citing updated issue `#N` spec — only for spec mismatches), OR
     - **Requirement-backed skip (`--set skipped`)** when the comment contradicts an explicit user/issue/PR requirement or would alter intended functionality (per the
       Disclaimer — reply MUST cite `#<N>`, `PR #<N>`, a GitHub `/issues/<N>` or `/pull/<N>` URL, or an explicit user/maintainer requirement AND state that the finding
       contradicts, conflicts with, or would alter that explicit intended requirement/behavior).
  5. **No bare assertions without proof:** ❌ "Already addressed" / "By design" / "Not applicable" without citing a commit SHA/diff link, updated issue `#N` spec, or
     requirement-backed conflict rationale. If a sticky re-appears after your reply, fix the code or fix the spec — NEVER repeat the same reply.
- **Combined behavior:** `human` comments ALWAYS use the interactive flow below; if ALL items are from auto-approved sources, skip the rest of Phase 2 and go straight to
  Phase 3 (auto-approved items are NEVER presented for user decision).

**Normal mode (interactive):**

🚨 **HARD RULE: Present ALL fetched items (pending AND auto-skipped) — never hide repeats or auto-skipped items.**

Run `uvx myk-pi-tools@latest reviews items {json_path}` and show its output as it is: one table per source, sorted by priority, with one number
sequence over all tables.

- After the tables, show options (`yes`/`no` per number + reason on `no`, `all`, `skip human/qodo/coderabbit` + reason, `skip ai` + reason), then collect ALL decisions in
  a single `AskUserQuestion` call (e.g., `'1 yes, 2 no: already addressed, skip coderabbit: duplicates human'`). Follow up with `AskUserQuestion` if any `no`/`skip` lacks
  a reason.

### Phase 3: Execute Approved Tasks

Delegate each approved comment to the appropriate specialist, passing the **FULL original review thread** (body, all replies, code suggestions/diffs, referenced locations
— never summarize/compress):

- **Qodo findings:** read `code_diff`, `evidence`, `evidence_refs`, `agent_prompt`, `qodo_response` (read FIRST), `previous_reply`. If `code_diff` is empty, locate code
  via every `evidence_refs` entry, `path`/`line`/`end_line`, or snippet from `evidence`.
- Implement provided code suggestions/diffs **exactly** (do not simplify or half-fix) — ONLY for approved findings that **preserve intended functionality**. NEVER apply
  a reviewer's diff that silently changes user-facing behavior or contradicts user/maintainer requirements (see Disclaimer above). **NO SKIP WITHOUT USER APPROVAL** —
  EXCEPT requirement-backed skips declined under the Disclaimer: declining a comment via `--set skipped` with a reply citing `#<N>`, `PR #<N>`, a GitHub issue/PR URL, or
  an explicit user/maintainer requirement and stating it contradicts/conflicts with/would alter that intended requirement/behavior never requires re-asking; only skipping
  a non-conflicting approved fix requires user approval (if you disagree with such a fix, ask the user first).
- Read the ENTIRE thread (top-level + replies) and fix ALL parts, secondary instructions, and `"Also applies to: X-Y"` multi-location references.
- **Post-fix check:** re-read original thread in full and verify every diff, file/line range, `"Also applies to"`, and reply clarification was addressed.

### Phase 3b: Finding Verification (MANDATORY)

After all fixes, verify EVERY **implemented** finding against the actual files. Items explicitly declined under the Disclaimer (`--set skipped` citing the requirement)
are skipped here — do NOT try to "repair" intentional behavior that preserves stated user requirements:

1. Read full description + code block (`code_diff` first; if empty, check `evidence_refs` like `file[28-52]`/`file[R28-52]`, `path`/`line`/`end_line`, and body — never
   skip due to empty `code_diff` or group by title).
2. Inspect the actual file at that location — if the problematic code still exists, fix it. Never mark `"pre-existing"` or `"by design"` without reading the referenced
   code.

### Phase 4: Review Unimplemented

If any approved tasks weren't implemented, review with user.

### Phase 5: Prepare Reply Mappings

🚨 **NEVER hand-edit `status`/`reply` in a reviews JSON** (bypasses posting and DB). Prepare one mapping file per target status (`reviews address` applies, posts, and
stores in Phase 8 after push):

```text
src/a.py:10|Fixed in abc1234                      # one finding (any line in [line, end_line] span)
src/a.py:10~backoff|Fixed the backoff in abc1234  # discriminator when spans overlap at line 10
src/a.py:*|Same reply for every finding in this file
*|All findings fixed in def5678                   # every pending finding
```

- **Span semantics (#945):** specific `<path>:<line>` matches `[line, end_line]`. When one span contains another in the same file, the outer finding matches only its own
  reported `line` (inner lines hit the inner finding); equal spans match only their own reported `line`. Never target sticky duplicates separately (paired automatically
  via cluster).
- **Atomic validation:** a rule matching 2+ distinct findings fails atomically (never run twice to split them). Disambiguate with `~<fragment>`, `<path>:*`/`*`, or (the
  ONE sanctioned JSON edit) narrow `line`/`end_line` in the JSON.
- **Statuses (`--set`):** `addressed` (post + resolve), `not_addressed` (post; human stays open, AI resolves), `skipped` (post skip reason; human stays open, AI
  resolves), `pending`, `failed`.
- **Declining a behavior-changing reviewer suggestion:** use `--set skipped` with a reply citing `#<N>`, `PR #<N>`, a GitHub issue/PR URL, or an explicit user/maintainer
  requirement and stating the finding contradicts/conflicts with/would alter that intended requirement/behavior (see Disclaimer above) — never silently implement it.
- **Decision mapping:** `yes` + code fixed → `addressed`; `yes` + fix failed → `not_addressed`; `no`/`skip` → `skipped` (with reason).
- **Autoqodo status rules (MANDATORY):** `addressed` means **code was changed**. If no code changed (by design, spec updated, deferred), status MUST be `skipped` (with
  reason referencing spec update if applicable) — never use `not_addressed` for "by design". 🚨 **NEVER skip/defer for "too much work"** (schema migration, refactoring,
  etc.) — fix it now.

### Phase 6: Testing

Run tests with coverage. **ALL tests must pass** before Phase 7 — fix any failure (even "pre-existing" or "unrelated").

### Phase 7: Commit & Push

**NEVER amend commits — always create NEW commits** (amending/force-pushing breaks Qodo/CodeRabbit re-evaluation). Auto mode: commit and push automatically. Interactive
mode: ask user first. Push before Phase 8.

### Phase 8: Post Replies (via `reviews address`)

Run one call per status group (omit `--json` to pick newest `pr-*-reviews.json` in `.pi/tmp`):

```bash
uvx myk-pi-tools@latest reviews address --json {json_path} --replies {mapping_file} --set addressed
uvx myk-pi-tools@latest reviews address --json {json_path} --replies {mapping_file} --set skipped
```

- **Multi-group retention:** while pending findings remain, a successful run posts its group and keeps the JSON on disk; the final group stores to DB and consumes the
  JSON. Body comments (CodeRabbit outside-diff/major/minor/nitpick/duplicate, Qodo sticky) get consolidated PR comments mentioning the reviewer.
- **Exit 0:** matched findings posted (`addressed` and AI `skipped`/`not_addressed` resolved; human `skipped`/`not_addressed` stay open).
- **Non-zero exit:** JSON is retained for safe re-run (already-posted entries are skipped; failed resolves retry). Fix `no findings matched` in mapping file or re-run
  failed posts/resolves — **NEVER delete or hand-edit a retained JSON**.

### Phase 9: Auto Polling Loop (`--autorabbit` / `--autoqodo`)

Skip if NEITHER flag was passed.

🚨 **ABSOLUTE RULE: NO USER INTERACTION DURING PHASE 9.** Never call `AskUserQuestion` or present options/questions — run silently until an exit condition holds. **Sole
exceptions:** (a) a `qodo_requirement_gap` requires an issue spec update (not a code fix) — ask via `ask_user` first; (b) a proposed behavior/scope change that is
genuinely ambiguous/unsettled — escalate via `ask_user` rather than silently altering behavior (see Disclaimer above; preserving maintainer intent always overrides
silent auto-fixes). A comment that CLEARLY contradicts an explicit user/issue/PR requirement is NOT ambiguous: handle it directly via `--set skipped` citing the
requirement — no `ask_user` needed. In headless peer sessions where `ask_user` is unavailable, preserve intended behavior via `--set skipped` (citing the requirement)
and surface the tradeoff to the parent session instead of blocking the loop.

#### 9a+9b: Wait and Fetch (background command)

Start one poll per active flag with `background_command` (`runtime` codemode namespace), both in the same turn when both flags are on, then **end your turn**. The result
arrives as a message. Never start an agent for it, poll, sleep, or report "still waiting".

```text
background_command({ name: "poll <source>", command: "uvx myk-pi-tools@latest reviews poll --brief --output-dir ${PROJECT_TMP_DIR} --source <source> [same arguments as Phase 1]" })
```

- Always pass `--source` (`coderabbit` or `qodo`).
- Append `--exit-on-rate-limit` to the `coderabbit` poll when `no_wait_rate_limit` is ON (standalone and dual mode). When it is OFF, leave it out, so the poll stays alive and
  resumes after the cooldown if the waiver checks do not hold.
- The output is a short JSON object: `approved`, `actionable` (count per source), `json_path`, and `qodo_cli_state` / `qodo_cleanup_response` when present. The comments
  themselves are in the file at `json_path`.

When a poll returns new comments, run Phases 2–8, then start that poll again (the other keeps running; never restart a `--source coderabbit` poll that already exited
with `"rate_limited": true`). Check `"approved"` and `"rate_limited"` in the returned JSON:

- **`"rate_limited": true` (from `--source coderabbit --exit-on-rate-limit` when `no_wait_rate_limit` is ON):**
  - **Standalone (`autoqodo` is OFF):** exit cleanly, noting CodeRabbit was rate-limited (include `wait_seconds` if present) and skipped per `--no-wait-rate-limit`.
  - **Dual mode (`autoqodo` is ON):** record CodeRabbit as retired due to rate limit (do NOT restart `--source coderabbit`) and keep waiting for the `--source qodo` poll
    (if Qodo already returned `"approved": true`, run the waiver check below immediately).

- **`"approved": true` → EXIT loop (or apply dual-mode rate-limit verification when both reviewers are active).**
  - **Dual mode (`--autorabbit --autoqodo`), Qodo approved, CodeRabbit rate-limited or still running:** CodeRabbit may be left out only when
    the code says so. Run it fresh and do what `next` says:

    ```bash
    uvx myk-pi-tools@latest reviews waiver --output-dir ${PROJECT_TMP_DIR} [same arguments as Phase 1]
    ```

    - `exit` (`waive` is `true`): stop a CodeRabbit poll that is still running with `subagent(asyncKill=<id>)`, then exit and say that CodeRabbit was
      rate-limited at `head_sha` and waived.
    - `fix-coderabbit-findings`: run Phases 2–8 on `json_path`, commit and push, and start `--source qodo` again for the new HEAD. A CodeRabbit poll
      that still runs is stopped and started again too; one that retired with `"rate_limited": true` is never restarted.
    - `poll-qodo`: start `--source qodo` again and wait for its approval of the current HEAD.
    - `wait-for-coderabbit`: keep waiting for the CodeRabbit poll. When it already retired, run the command once more after 5 minutes; still not
      waived → exit with an explicit **non-waived failure** that names every entry of `failed`.
  - Check `qodo_cli_state` vs top-level aggregate `approved`: ONLY when `qodo_cli_state.approved` is `true` AND `qodo_cli_state.review_complete` is `false` AND
    `qodo_cli_state.status` != `completed` (e.g. `skipped`), state plainly that Qodo approved on a clean findings catalog at head while its review run was
    skipped/incomplete (`status: completed` is never skipped). If `qodo_cli_state.approved` is `false` or Qodo is still reviewing, another reviewer approved — do NOT
    claim/imply Qodo approved.
  - On every exit show **only** the output of `uvx myk-pi-tools@latest reviews outcome <pr_number>` as it is: the tradeoffs (findings answered without a
    code change) and the remaining findings, over all cycles. No per-cycle summaries.

- **`"approved": false` (and not `"rate_limited": true`) → Process ALL actionable items in the same cycle** (never cherry-pick):
  1. Review thread comments (`thread_id` present) → Phases 2–8.
  2. Sticky findings (no `thread_id`, type starts with `qodo_`) → Phases 2–8.
  3. `qodo_cleanup_response` (if non-empty) → address every item ("fixed"/"addressed" → no code change; "still open/relevant/actionable" → fix code, commit, push; unclear
     → `uvx myk-pi-tools@latest reviews ask-qodo "<question>"`).
  Commit, push, and restart the poll.

#### 9c: Exit Conditions (MANDATORY)

Exit ONLY when: (1) `reviews poll` returns `"approved": true` and, in dual mode, both reviewers approved or `reviews waiver` says `exit`, OR
(2) standalone `--autorabbit --no-wait-rate-limit` receives `"rate_limited": true`, OR (3) dual mode reaches the non-waived failure above, OR (4) the
user sends `"stop"`, `"exit"`, `"done"`, or `"quit"` (or `Ctrl+C`).
**FORBIDDEN:** calling `AskUserQuestion`/asking to continue (the sole exceptions above still apply), exiting on "no new comments"/"loop seems complete"/command or API
errors (log error, wait 5 min, retry 9a).
Emit concise `[auto]` progress lines (`Cycle {N} complete...`, `Checking...`, `Found {N} new comments...`, `No new comments...`, `CodeRabbit rate-limited...`, `🎉 {source}
approved...`).

## Qodo Review-Session Loops (Storage — MANDATORY)

`pr-review-session` loops bypass GitHub review comments until convergence, so every completed round MUST follow this exact order — store AFTER `mark-implemented` on a
**fresh** fetch (never store poll-time snapshots; re-storing refreshes attribution idempotently per UUID and keeps the JSON):

```bash
# 1. Poll
qodo read pr-review-session findings --pr-url <pr-url> --json 2>/dev/null | head -1 > ${PROJECT_TMP_DIR}/qodo-<pr>-<sha>.json
# 2. Fix and resolve
qodo pr-review-session mark-implemented --finding-ids <ids> --explanation "..." --json
# 3. Fresh fetch + idempotent DB store (repeat once more at clean convergence)
qodo read pr-review-session findings --pr-url <pr-url> --json 2>/dev/null | head -1 > ${PROJECT_TMP_DIR}/qodo-<pr>-<sha>.json
uvx myk-pi-tools@latest reviews store-session ${PROJECT_TMP_DIR}/qodo-<pr>-<sha>.json
```
