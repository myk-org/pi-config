# Curating Project Memory

Project memory is what Pi carries from one session to the next. This page covers adding entries yourself, letting Pi capture them automatically, and auditing what it has learned. You should care because memory you save once stops you from repeating yourself, and memory you let accumulate becomes the basis for skills and enforced rules.

## The Big Picture

Memories live as plain Markdown bullets under `.pi/memory/topics/`, one file per category. Two entry points write to them:

- The `uvx myk-pi-tools@latest memory` CLI, for entries you decide on yourself.
- Pi's automatic capture, for preferences it notices in your messages.

## Quick Example

```bash
# Project preference
uvx myk-pi-tools@latest memory add -c preference -s "Always use uv run" --pinned

# Architectural decision
uvx myk-pi-tools@latest memory add -c decision -s "Use Redis for shared caching"

# Repeated pitfall
uvx myk-pi-tools@latest memory add -c mistake -s "Buildah chown -R skips the target dir on this OS"
```

## Step-by-Step

### 1. Save a memory from the CLI

Run `uvx myk-pi-tools@latest memory add -c <category> -s "<summary>"` from the project root. Both `-c` and `-s` are required.

### 2. Choose the right category

Use short, specific summaries. The CLI accepts these categories:

| Category | Use it for |
|---|---|
| `preference` | How you want work done |
| `decision` | A project choice that should stay consistent |
| `mistake` | A failure mode worth avoiding |
| `pattern` | A recurring convention or approach |
| `lesson` | A correction or practical takeaway |
| `done` | A completed milestone worth remembering |

> **Tip:** Keep each memory to one line. Short, concrete entries are easier for Pi to reuse well.

### 3. Pin rules that should not fade

```bash
uvx myk-pi-tools@latest memory add -c preference -s "Always use uv run" --pinned
```

Use `--pinned` for rules you want to keep stable over time. Pinned entries are protected during background cleanup and consolidation.

A good rule of thumb:

| If the memory is... | Save it as... |
|---|---|
| A long-term project rule | `--pinned` |
| A normal lesson from recent work | regular memory |
| A one-off observation | regular memory, only if it will matter again |

### 4. Save memories directly from chat when that is faster

Inside a Pi session, just ask for it in plain language, or call the `memory_add` tool directly:

```text
Remember that we always use uv run for Python commands in this repo.
```

The `memory_add` tool takes `category`, `text`, and an optional `pinned` flag, and writes the same topic file the CLI does. Use this when you are already in a session and want to save something without leaving chat.

### 5. Audit memory quality and promotion status

```bash
uvx myk-pi-tools@latest memory status
```

This gives you a quick health check of the memory system, including:

- topic-backed memory currently being injected as context
- code-enforced entries
- open promotion candidates

Use this when memory feels noisy, when a rule should probably become a hard guard, or when you want to confirm the project is learning from repeated corrections.

## Advanced Usage

### Let Pi capture preferences automatically

You do not need to save every preference manually. During normal conversation, Pi automatically looks for explicit signals such as:

- “I prefer…”
- “always use…”
- “never use…”

When those statements are clear enough, Pi records them as project preferences and reinforces them when they show up again later.

Automatic capture has three guards worth knowing:

- Messages shorter than 20 characters are ignored.
- Anything starting with `/` is skipped, so slash commands never become memories.
- The same preference is not re-extracted within a one-hour cooldown.

> **Note:** Automatic capture works best when you phrase the rule as a short, direct instruction instead of a long explanation.

### Inspect where memory is stored

```bash
uvx myk-pi-tools@latest memory path
```

Use this when you want to inspect the memory directory itself, back it up, or compare projects. This is especially useful if you work across multiple repositories and want to confirm you are editing the right project memory.

### Consolidate memory in the background

Configure automatic dreaming in `/pi-config-settings` (`dream_auto_enable`, default `true`, and `dream_interval_hours`, default `3`), or ask Pi to trigger/toggle it via `memory_dream`.

Background consolidation helps by:

- extracting durable lessons from past sessions
- deduplicating similar entries
- reorganizing topic files
- preserving pinned entries
- synthesizing `$0` efficiency findings (`efficiency-candidates.jsonl`) into propose-only `destination: optimize` items in `.pi/memory/promotions.md`

See [Background Memory Consolidation (Dreaming)](background-dreaming.html) and [Configuration & Settings](configuration.html) for details.

### Review efficiency findings with `/optimize`

A zero-LLM metadata collector records oversized (`>15 KB` or truncated), repeatedly failing/polled, and slow (`>120s`) tool invocations — plus best-effort `rtk` project telemetry — into `.pi/memory/efficiency-candidates.jsonl` without rewriting tool outputs or storing secrets/stdout. Dream aggregates recurring waste into propose-only `destination: optimize` entries in `.pi/memory/promotions.md`.

Efficiency findings are never injected into `<project_memory>`, so normal turns pay zero extra tokens. When findings are pending:

- The TUI footer shows a compact `⚡N` badge (hidden when `0`) with a hover/click tooltip.
- PiDash exposes `pendingOptimizations` and `pendingOptimizationCount` on `GET /api/memory` and renders a collapsible **Efficiency Findings** section in `MemoryPanel` with **Copy**, **Run `/optimize`**, and **Dismiss** actions.
- Run `/optimize` to verify each referenced file and choose via `ask_user` which optimizations to apply or dismiss, or run `/optimize dismiss <id|all>` to dismiss findings at zero LLM cost.

### Migrate older memory data into topic files

```bash
uvx myk-pi-tools@latest memory migrate
```

If your project still has older memory data from a previous format, run this once to move it into the current topic-based layout. This is mainly useful when upgrading an existing project rather than starting fresh.

### Learn from review feedback automatically

When you skip a code review finding for a reason that applies more broadly, Pi can reuse that decision in future reviews so the same kind of complaint does not keep coming back.

Use this together with your PR workflow, then review the results in later cycles. See [Automating Code Reviews](automating-code-reviews.html) for details.

### Distill addressed review findings into lessons

When `uvx myk-pi-tools@latest reviews address` finishes applying replies, the orchestrator distills the findings that were **addressed** (not skipped) from the review database into compact, chatter-filtered `lesson` candidates in `.pi/memory/learning-candidates.jsonl` — repo-scoped, concrete, capped at five per fire. Conversational reply meta-chatter (for example `"Thanks for the update..."`, `"Finding N is addressed..."`, `"The changes address..."`, `"The extraction improves..."`, `"partially addressed"`) is filtered out at both extraction (`title_extraction.py` / `review-learning.ts`) and recall time so meta-replies never become fake lessons. Each candidate carries finding-id provenance (`reviews.db:<finding-id>;<owner>/<repo>`), and Dream (`dreaming.ts`, Step `3d`) acts as the single synthesizer that consolidates queued review + PR retro candidates into `topics/*.md` (respecting `<20 entries/topic`) and proposes `promotions.md` graduations when mistakes recur across PRs or sessions.

Distillation runs in the background right after the address command completes and never blocks the review flow. It also fires when `uvx myk-pi-tools@latest reviews store-session` completes — the command a Qodo `pr-review-session` loop runs after every review round — so session-reviewed PRs queue candidates the same way. Disable it with `review_learning: false` in your project settings.

> **MANDATORY COUPLING — reviews DB ↔ review-learning.** The reviews database
> (`.pi/data/reviews.db`, owned by `uvx myk-pi-tools@latest reviews store` / `store-session`)
> is the SINGLE SOURCE for review-learning: distillation reads addressed
> findings from it, and write-time injection queries it per path. Any change to
> the store path — schema, status vocabulary, a new store entry point — MUST
> keep `getAddressedComments` / `getLatestReview` (extensions/orchestrator/review-learning.ts)
> working, and any NEW way of putting rows in the DB MUST trigger or feed
> distillation. Breaking this coupling silently stops all review learning
> (it happened once: session-loop PRs #931/#937/#939 stored nothing and taught
> nothing — issues #942 and this one).

The same lessons come back at **write time**. Three injection surfaces query the review database and the lesson store for the files you are about to touch, ranked by how often each path's findings recurred, and append a bounded `<review-lessons>` block: before a turn starts (paths named in your prompt plus the issue-branch diff go into the system prompt as a section), on the first write or edit to a path discovered mid-run (appended to the tool result, once per path per session), and when a task is dispatched to an eligible specialist subagent (appended to the task text for authoring agents declaring `write` or `edit` and code reviewers `reviewer` / `code-reviewer-*`, skipping ops, read-only, planning, E2E, and meta-review agents such as `git-expert`, `github-expert`, `test-runner`, `scout`, `planner`, `debugger`, `docs-fetcher`, `security-auditor`, `pr-retro`, `e2e-test-planner`, `e2e-test-executor`, and `issue-reviewer-*` before querying SQLite). Every surface is mechanical — no model calls — and omits the block entirely when nothing is relevant, so unaffected runs pay zero tokens. The same `review_learning` setting gates all three.

Both review-handler modes are covered by the address hook: interactive mode runs `uvx myk-pi-tools@latest reviews address` in Phase 8 directly, and the auto polling loop (`--autorabbit` / `--autoqodo`) replays Phases 2–8 — including address — in the same main session after each poll result returns new comments. The poll worker process itself never calls address (`reviews poll` only fetches and posts status comments via the GitHub API), so the hook sees every address completion in both modes without any special handling.

### Know when to use memory versus hard guards

Use memory for guidance such as preferences, patterns, and decisions. Use a command guard when a rule must be enforced mechanically, not just remembered.

Examples:

| Need | Better fit |
|---|---|
| “Prefer this style in this repo” | Project memory |
| “Never allow this dangerous command” | Command guard |
| “Remember this design choice for future work” | Project memory |
| “Block this action unless another step happened first” | Command guard |

See [Implementing Command Guards](safety-enforcements.html) for details.

## Troubleshooting

- **A saved rule does not seem to affect later sessions:** Run `uvx myk-pi-tools@latest memory show` and confirm the entry is present. If it is critical, save it again as a pinned memory with a shorter, clearer summary.
- **Automatic background consolidation does not run:** Confirm `dream_auto_enable` is `true` and check `dream_interval_hours` (and optional `internal_operations_provider` / `internal_operations_model`) in [Configuration & Settings](configuration.html).
- **Memory feels too noisy or repetitive:** Check `uvx myk-pi-tools@latest memory status`, keep entries one-line and specific, then ask Pi to run `memory_dream(action="run")` to consolidate the store.
- **You need deeper scoring and lifecycle details:** See [Memory Architecture](memory-architecture.html) for details.

## Related Pages

- [Memory Architecture](memory-architecture.html)
- [Background Memory Consolidation (Dreaming)](background-dreaming.html)
- [Implementing Command Guards](safety-enforcements.html)
- [Configuration & Settings](configuration.html)
- [Built-in Workflow Commands](built-in-workflows.html)
