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

Print one table per non-empty source (`human`, `qodo`, `coderabbit`), sorted `HIGH → MEDIUM → LOW`, with a global `#` counter across tables:

```text
## Review Items: {source} ({total} total, {auto_skipped} auto-skipped)

| # | Priority | File | Line | Summary | Status |
|---|----------|------|------|---------|--------|
| 1 | HIGH | src/storage.py | 231 | Backfill destroys historical chronology | Pending |
| 2 | LOW | src/utils.py | 42 | Unused import | Auto-skipped (skipped): "style only" |
```

- Always use a table (never bullets/prose); Summary = 1–2 lines (+ `"Also applies to"` refs); Status = `Pending` or `Auto-skipped ({original_status}): "{reason}"`.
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

#### 9a+9b: Wait and Fetch (combined async)

Leave `fireAndForget` unset (poll output is required; see `40-critical-rules.md`) and pass `taskId` (`-1` if unlinked; see `60-task-tracking.md`). After spawning, **end
your turn** — never poll, sleep, or re-spawn; do not report "still waiting".

**Always pass `--source` explicitly.** Spawn one async `worker` per active flag (in parallel when both are on), with **NO timeout** on the bash call (sleeps 300s/cycle,
can run 30+ min). Whenever `autorabbit` is ON and `no_wait_rate_limit` is ON — in **both** standalone `--autorabbit --no-wait-rate-limit` and dual
`--autorabbit --autoqodo --no-wait-rate-limit` modes — append `--exit-on-rate-limit` to the `--source coderabbit` poll command. When `no_wait_rate_limit` is OFF, omit
`--exit-on-rate-limit` so the CodeRabbit worker stays alive and resumes after cooldown if waiver checks do not hold:

- Task template (`<source>` = `coderabbit` or `qodo`; append `--exit-on-rate-limit` whenever `source=coderabbit` and `no_wait_rate_limit=ON`):
  `Run: uvx myk-pi-tools@latest reviews poll --output-dir ${PROJECT_TMP_DIR} --source <source> [--exit-on-rate-limit] [same arguments as Phase 1]. Return the EXACT raw stdout
output — do NOT summarize, interpret, or rephrase it. IMPORTANT: Do NOT set a timeout on the bash call — this command sleeps 300s between cycles and can run for 30+ minutes.`

When a worker returns new comments, run Phases 2–8, then re-spawn that worker (the other keeps running; never re-spawn a `--source coderabbit` worker that already exited
with `"rate_limited": true`). Check `"approved"` and `"rate_limited"` in the returned JSON:

- **`"rate_limited": true` (from `--source coderabbit --exit-on-rate-limit` when `no_wait_rate_limit` is ON):**
  - **Standalone (`autoqodo` is OFF):** exit cleanly, noting CodeRabbit was rate-limited (include `wait_seconds` if present) and skipped per `--no-wait-rate-limit`.
  - **Dual mode (`autoqodo` is ON):** record CodeRabbit as retired due to rate limit (do NOT re-spawn `--source coderabbit`) and keep waiting for the `--source qodo` worker
    (if Qodo already returned `"approved": true`, run the dual-mode waiver verification immediately).

- **`"approved": true` → EXIT loop (or apply dual-mode rate-limit verification when both reviewers are active).**
  - **Dual-mode (`--autorabbit --autoqodo`) rate-limit early-exit / fallback waiver:** whenever `--source qodo` returns `"approved": true` and either `--source coderabbit`
    already exited early with `"rate_limited": true` (with `--no-wait-rate-limit`) OR `--source coderabbit` is still running (including fallback dual mode without
    `--no-wait-rate-limit`):
    1. **Run fresh checks at current HEAD:** read PR head SHA and merge state freshly via `github-expert` (`gh pr view <pr_number> --json headRefOid,mergeStateStatus`),
       run a fresh review fetch (`uvx myk-pi-tools@latest reviews fetch --output-dir ${PROJECT_TMP_DIR}`) to inspect ALL actionable CodeRabbit items including
       review-body findings (never rely on GraphQL threads alone), run a fresh GitHub GraphQL unresolved-thread count across ALL reviewers (human, Qodo, and CodeRabbit),
       and run `uvx myk-pi-tools@latest coderabbit check <owner/repo> <pr_number>` (~1s) to inspect the canonical `CodeRabbit` check-run at current `headRefOid`.
    2. **Verify ALL five hold:** (a) explicit exact-HEAD Qodo approval (`qodo_cli_state.approved == true` AND `qodo_cli_state.commit_sha == headRefOid` — do NOT treat
       timestamp-only sticky-comment fallback approval with `qodo_cli_state == null` as exact-HEAD proof), (b) fresh `reviews fetch` reports `0` actionable CodeRabbit
       findings (including review-body findings), (c) fresh unresolved-thread count across every reviewer (human, Qodo, CodeRabbit) is known and strictly `0`, (d) `coderabbit
       check` confirms `rate_limited: true` at exact current HEAD (`head_sha == headRefOid`), and (e) GitHub branch protection is NOT `BLOCKED` on the `CodeRabbit` check-run
       (`mergeStateStatus != "BLOCKED"`).
    3. **Act on the result (never leave the loop stuck):**
       - **All five hold:** if the CodeRabbit worker is still running, call `asyncKill` on it; then exit cleanly noting CodeRabbit was rate-limited at `headRefOid` and waived
         after Qodo approved at exact HEAD (displaying the two summary tables below).
       - **Fresh `reviews fetch` found actionable CodeRabbit findings (including review-body findings):** process ALL of them through Phases 2–8, commit & push, and re-spawn
         `--source qodo` to re-verify at the new HEAD; if a `--source coderabbit` worker is still active, call `asyncKill` on it and disregard any pending pre-push result
         before spawning a fresh `--source coderabbit` replacement for the new HEAD (never re-spawn a CodeRabbit worker that was retired by `"rate_limited": true`).
       - **Exact-HEAD Qodo proof is missing/stale (`qodo_cli_state == null` or `commit_sha != headRefOid`):** re-spawn `--source qodo` to wait for exact-HEAD Qodo approval
         (do NOT re-spawn a retired CodeRabbit worker).
       - **Any other check fails (`coderabbit check` does NOT confirm `rate_limited: true` at `head_sha == headRefOid`, `mergeStateStatus == "BLOCKED"`, or unresolved threads
         remain open):** if `--source coderabbit` is still running, do NOT waive — keep waiting for the CodeRabbit worker. If `--source coderabbit` already exited early with
         `"rate_limited": true` (no active worker remains and it must NOT be re-spawned), do NOT falsely waive — retry fresh verification once after 5 min if transient or
         inconclusive, otherwise exit with an explicit **non-waived failure** clearly reporting every unmet condition and the two exit summary tables below.
  - Check `qodo_cli_state` vs top-level aggregate `approved`: ONLY when `qodo_cli_state.approved` is `true` AND `qodo_cli_state.review_complete` is `false` AND
    `qodo_cli_state.status` != `completed` (e.g. `skipped`), state plainly that Qodo approved on a clean findings catalog at head while its review run was
    skipped/incomplete (`status: completed` is never skipped). If `qodo_cli_state.approved` is `false` or Qodo is still reviewing, another reviewer approved — do NOT
    claim/imply Qodo approved.
  - Display **only** the two summary tables below on exit (from approval JSON / `metadata.json_path` / DB — no per-cycle summaries):
    1. `## Tradeoffs ({count})` (`# | Type | File | Finding | Resolution`): every finding across ALL cycles replied without a code change (`All findings fixed with code
       changes.` if 0).
    2. `## Remaining Findings ({count})` (`# | Type | File | Finding | Why remaining`): only `not_addressed`/`failed` items, NOT `skipped` (`All findings resolved.` if
       0).

- **`"approved": false` (and not `"rate_limited": true`) → Process ALL actionable items in the same cycle** (never cherry-pick):
  1. Review thread comments (`thread_id` present) → Phases 2–8.
  2. Sticky findings (no `thread_id`, type starts with `qodo_`) → Phases 2–8.
  3. `qodo_cleanup_response` (if non-empty) → address every item ("fixed"/"addressed" → no code change; "still open/relevant/actionable" → fix code, commit, push; unclear
     → `uvx myk-pi-tools@latest reviews ask-qodo "<question>"`).
  Commit, push, and re-spawn the poll.

#### 9c: Exit Conditions (MANDATORY)

Exit ONLY when: (1) `reviews poll` returns `"approved": true` (including dual-mode `--autorabbit --autoqodo` waiving a rate-limited CodeRabbit worker — whether
early-exited via `--no-wait-rate-limit` or still running — once ALL five verification checks in 9a+9b hold at exact current `headRefOid`), OR (2) standalone `--autorabbit
--no-wait-rate-limit` (when `--autoqodo` is OFF) receives `"rate_limited": true` from `reviews poll --source coderabbit --exit-on-rate-limit`, OR (3) dual-mode
`--autorabbit --autoqodo --no-wait-rate-limit` reaches an explicit non-waived failure after CodeRabbit retired on rate limit and a non-recoverable waiver check in 9a+9b
fails (without re-spawning CodeRabbit), OR (4) user explicitly sends `"stop"`, `"exit"`, `"done"`, or `"quit"` (or `Ctrl+C`).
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
