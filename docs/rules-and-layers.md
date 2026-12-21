# Rules and Layers

Rules are markdown files injected into the orchestrator's system prompt at the start of every agent turn. They are the behavioural contract: what the orchestrator is allowed to do, which specialist agent to route work to, when to run a review loop, when to write documentation.

Rules are **not** documentation for you to read. They are instructions for the model. This page explains how they load, how you add or override them, and what happens when a setting they depend on is missing.

## The three layers

The orchestrator scans three directories, in this order:

| Layer | Path | Scope |
| --- | --- | --- |
| Package | `<pi-config>/rules/` | All users, all projects (shipped with pi-config) |
| User | `~/.pi/agent/rules/` | All projects for this user |
| Project | `<project>/.pi/rules/` | The current project only |

Later layers override earlier ones. **The override is by filename, not by content.**

The loader builds a map from filename to the list of paths that provided it, walking the layers in order so the project path ends up last. For each filename it then tries candidates from last to first — project, then user, then package — and takes the first one it can read.

The consequence that matters in practice:

- If `~/.pi/agent/rules/40-critical-rules.md` and the package `rules/40-critical-rules.md` both exist, **only the user copy is loaded.** The package one is not merged in, appended, or diffed. Your file is a complete replacement.
- If the user layer has `70-my-rule.md` and the project layer has `80-my-other-rule.md`, **both are loaded**, alongside every package rule. Layering does not shadow across different filenames.

So a layer "wins" per file, and the only way to remove a package rule is to shadow its exact filename.

### Numeric prefixes

The project convention is to number files so that ordering is obvious and layers stay separate in the listing:

| Layer | Conventional range |
| --- | --- |
| Package | `00-69` |
| User | `70-89` |
| Project | `90-99` |

Two things to be clear about, because this is easy to get wrong:

1. **The ranges are a convention, not enforced behaviour.** The loader contains no numeric range check whatsoever. Nothing rejects a `05-*.md` file in the user directory or a `30-*.md` file in the project directory. The ranges appear in `README.md`, `AGENTS.md`, and `contributing/enforcement-honesty-map.md`; they are a naming discipline, not a mechanism.
2. **Ordering comes from the filename, sorted alphabetically.** After override resolution, the surviving files are sorted with `localeCompare` and joined in that order. The numeric prefixes are what make that alphabetical order match the intended reading order. This is why `00-` before `60-` works: the zero-padded numbers sort lexicographically.

### Other loading details

- Only files ending in `.md` are considered. Directories are skipped; symlinks to files are followed.
- A missing directory is ignored silently (`ENOENT`). Any other read error is logged at debug level and that layer contributes nothing.
- Files larger than **128 KB** are skipped with a debug log. Note the subtlety: an oversized file is treated as *handled*, so the loader does **not** fall back to a lower-precedence copy of the same filename. An oversized override silently shadows the package rule rather than deferring to it.
- If, after all layers, **no** rule file loads successfully, the orchestrator falls back to a single hardcoded line: `[ORCHESTRATOR RULES] You are a MANAGER. Delegate work to subagents.` This is the only guaranteed behaviour if rules are broken.
- Rules are injected only for the orchestrator. When `PI_SUBAGENT_CHILD === "1"`, the entire rules block is skipped. Several rule files open with a "if you are a specialist agent, ignore this" scope note for the same reason.

## The sixteen package rules

| File | What it is for |
| --- | --- |
| `00-orchestrator-core.md` | The core contract: the delegation model (orchestrator delegates, never implements directly), the allowed direct actions, and a mandatory pre-implementation checklist. Most of the file is gated behind `orchestrator_edit_write_block`. |
| `05-issue-first-workflow.md` | Concise pre-implementation checklist (root cause, issue creation, confirmation, branch), issue format, target-template precedence, external-repo policy handoff, and `## Done` completion rule. |
| `10-agent-routing.md` | Intent-based domain-to-agent routing table, internal agents, `worker` fallback, and model override usage. |
| `20-code-review-loop.md` | The mandatory review loop (gated on `review_loop_enforcement`), post-merge PR retrospective (`pr_retro_on_merge`), and the untrusted advisor observation note (`advisor_enabled`). |
| `25-documentation-updates.md` | A reminder to update `README.md`, `AGENTS.md`, and repo-specific doc files after adding, changing, or removing code, features, commands, agents, or dependencies. |
| `30-prompt-templates.md` | What happens when a `/command` prompt template is invoked: the prompt is the authority, the orchestrator executes it, and sub-steps are delegated only when the prompt says so. |
| `35-memory.md` | Concise always-on project memory core: proactive search/reinforce/add rules, standing test, capacity threshold, and contradiction conflict resolution. |
| `36-memory-reference.md` | Lazy-loaded (`alwaysApply: false`, `tools: ["memory_*"]`, memory/dream/promotion keywords) detailed reference: when-to-write table, code-enforced triggers/actions/verifiers, dreaming actions, skills, and promotions. |
| `40-critical-rules.md` | Concise cross-cutting mandates: questions-are-not-instructions, parallel execution & `fireAndForget` dreaming-only, `codemode` & `runtime` tools pointer, headless user interaction (`{{IFNOT:interactive_tui}}` / `coms_active`), technical honesty, and web/files/`uv`/rtk/external-repo basics. |
| `45-file-preview.md` | Lazy-loaded (`alwaysApply: false`, HTML/SVG/TSX/JSX globs and `html`/`preview`/`browser`/`frontend`/`localhost`/`mockup`/`httpd` keywords) workflow to serve generated HTML/frontend files via `httpd.py`. |
| `46-external-security-audit.md` | Lazy-loaded (`alwaysApply: false`, package-manifest globs and external-code/adopt/install/MCP/skill keywords) detailed security audit checklist complementing the always-on `security-auditor` guard in `40-critical-rules.md`. |
| `47-cron-manage.md` | Lazy-loaded (`alwaysApply: false`, `tools: ["cron_manage"]`, cron/schedule keywords) guidance for `cron_manage` `edit`/`pause`/`resume` and `quiet_on_noop`. |
| `50-agent-bug-reporting.md` | Concise workflow for asking the user before filing a bug report on flawed instructions in bundled agents under `agents/`. |
| `55-coms-protocol.md` | Concise always-on COMS core: activation (`coms_start`/`coms_stop`), inbound reply rule, outbound send rule, and peer-spawning discipline. Gated by `requires: coms_active`. |
| `56-coms-reference.md` | Detailed COMS reference (peer-spawning table, Podman file-provisioning guide, full tool reference, queue management, and structured remote task delegation). Gated by `requires: coms_active` and lazy-loaded (`alwaysApply: false`). |
| `60-task-tracking.md` | Mandatory task tracking for multi-action work: `TaskBulkCreate` first, board reconciliation, lifecycle, side questions, `[you]` user-assigned tasks, and async `taskId` enforcement. |

Rules with `alwaysApply: false` contribute zero tokens to the base system prompt until a matching tool, file glob, or prompt keyword triggers them.

## Conditional assembly

Rules are assembled per file: frontmatter gate first, then conditional blocks, then join, then placeholder substitution. Conditionals are evaluated **per file, before the join**, specifically so that an unclosed `{{IF}}` in one rule cannot match a `{{/IF}}` in another and silently strip the rules in between.

### `{{IF:}}` and `{{IFNOT:}}`

Wrap a block in markers to keep or drop it based on a setting:

```markdown
{{IF:use_worktrees}}
Worktree-based branch operations are mandatory.
{{/IF}}

{{IFNOT:review_loop_enforcement}}
Reviews are advisory in this project.
{{/IFNOT}}
```

Opening and closing markers must match kind: `{{IF}}` closes with `{{/IF}}`, `{{IFNOT}}` with `{{/IFNOT}}`.

Nesting is supported and tracked with a stack, so an inner block inside an outer block is fine.

### Comparisons

The key may be compared to a literal instead of being tested for truthiness:

```markdown
{{IF:review_loop_enforcement==true}}
{{IF:commit_trailer!=Assisted-by}}
```

Supported operators are `==` and `!=`. Supported literals are `true`, `false`, `null`, numbers, and single- or double-quoted strings. A bare, unquoted non-matching token is kept as a plain string.

Truthiness follows one helper: `false`, `null`, `undefined`, `""`, `0`, an empty array, and an empty object are falsy. Everything else — including non-empty strings like `"false"` — is truthy.

### Fail-closed behaviour

This is the part worth knowing, because it is stricter than "if in doubt, show the content".

**An unknown or malformed condition drops the block, and warns.**

`conditionHolds` checks the key against the known settings keys. If the key is not a known setting, it emits a warning and returns `false` *before* the inversion for `IFNOT` is applied. So a typo fails closed in both directions:

- `{{IF:review_loop_enforcment}}` → block removed. You lose the content you wanted.
- `{{IFNOT:review_loop_enforcment}}` → block **also** removed. The negation does not rescue it.

A malformed condition expression (empty, or not matching the key/operator/literal grammar) behaves the same way: warn, drop, no inversion.

Warnings go to the extension log at warn level under the `rule assembly:` prefix. If a rule you expected is silently absent, check the logs for that prefix before assuming the setting is off.

**Unbalanced markers are the exception.** They do not drop content. If a closer is missing, or the closer kind does not match the opener, the text from the open marker to the end is left in place verbatim, markers included, with a warning. A stray closer is also passed through with a warning. This is deliberately non-destructive, but it does mean a typo in a marker can leak literal `{{IF:...}}` text into the prompt.

**Table repair.** After conditionals run, blank lines between consecutive markdown table rows are collapsed to a single newline, so removing a conditional row does not break table adjacency. This applies within a file and across join boundaries.

### Feature predicates

Two keys are not settings but act like them, and are only available in the **truthy** form:

| Key | True when |
| --- | --- |
| `coms_active` | A coms session is active (`/coms start` has been run). |
| `interactive_tui` | An interactive TUI is attached (`ctx.mode === "tui"`, `ctx.hasUI !== false`, and `PI_COMS_SUPERVISED_PEER` unset). |

Feature predicates are consulted only for a bare `{{IF:key}}`. Writing `{{IF:coms_active==true}}` falls through to the settings lookup, where `coms_active` is not a known key, and therefore fails closed with a warning — the block is dropped. Use the bare form.

### Frontmatter gate and scoped lazy rules

A rule file can start with a YAML frontmatter block between `---` fences to gate loading or defer injection until a matching file, tool, or prompt keyword is used (#1415, #1684):

```markdown
---
enabled: true
requires_setting: pidash_enable
requires: coms_active
alwaysApply: false
globs:
  - "**/*.py"
  - "Dockerfile*"
tools: ["bash", "edit", "write", "coms_*"]
keywords: ["coms", "peer*", "spawn*"]
---
```

| Field | Type | Default | Behaviour |
| --- | --- | --- | --- |
| `enabled` | boolean | `true` | Set to `false` to skip the rule completely (useful for disabling a lower-layer rule by filename override). |
| `requires_setting` | string | — | Names a settings key; the file loads only when that setting is truthy. Unknown keys warn and exclude the file. |
| `requires` | string | — | Names a feature predicate (`coms_active`, `interactive_tui`); the file loads only when true. Unknown names warn and exclude the file. |
| `alwaysApply` | boolean | `true` when none of `globs`, `tools`, or `keywords` is set; `false` otherwise | When `true`, the rule is assembled into the base `orchestrator_rules` system prompt section. When `false`, the rule is held back as a lazy rule. |
| `globs` | string or list | `[]` | POSIX glob patterns (inline `[...]` or YAML `- ` block list). Patterns without `/` match both the path and its basename (so `Dockerfile*` matches `docker/Dockerfile.prod`). |
| `tools` | string or list | `[]` | Exact tool names or `*` wildcard patterns (e.g. `bash`, `edit`, `write`, `coms_*`). |
| `keywords` | string or list | `[]` | Case-insensitive prompt keywords with alphanumeric word-boundary guards and optional `*` wildcards over identifier characters (e.g. `coms`, `peer*`, `spawn*`). |

Matching and delivery rules for lazy rules:

- **Backwards compatibility:** rules with no frontmatter (or only `requires` / `requires_setting`) remain `enabled: true` and `alwaysApply: true`.
- **Override precedence:** project > user > package override by filename runs before frontmatter parsing, so a project rule can change a package rule's scope or disable it with `enabled: false`.
- **Combining `globs`, `tools`, and `keywords`:**
  - `globs` only → matches when a user prompt mentions a matching file path (`before_agent_start`) or a tool call operates on a matching path (`tool_call` / `tool_result`).
  - `tools` only → matches when any listed tool (exact or `*` glob) is called (`tool_call` / `tool_result`).
  - Both `globs` and `tools` → requires **both** a listed tool and a matching path (AND).
  - `keywords` → matches when a user prompt mentions a matching keyword (`before_agent_start`). When combined with `tools` and/or `globs`, a rule loads if **either** the prompt keyword matches **or** the tool/glob scope matches (OR).
- **Cache-safe delivery & deduplication:** lazy rules never mutate the cached base `orchestrator_rules` system prompt section. Rules matched on `tool_call` / `tool_result` are appended to the model-facing tool result (`<scoped_rules>`) in the same turn (nested tool calls inside `codemode` bubble matched rules up via `parentToolCallId` to the outer `codemode` tool result so QuickJS return values are never mutated); rules matched from prompt paths or keywords (or undelivered from a blocked `tool_call`) are delivered in the hidden `orchestrator-turn-context` message on `before_agent_start`. Each lazy rule is injected **once per session** and resets on `session_start` or `session_compact`.

`rules/55-coms-protocol.md` uses `requires: coms_active` to keep the concise always-on COMS core gated to active COMS sessions, while `rules/56-coms-reference.md` uses `requires: coms_active`, `alwaysApply: false`, `tools: ["coms_*"]`, and `keywords: ["coms", "peer*", "spawn*"]` to lazy-load detailed spawning, Podman provisioning, queue, and remote-task guidance on demand.

Blank lines and `#` comments inside frontmatter are ignored; lists support both inline `[a, b]` syntax and indented `- item` block lists.

## Placeholders in rules

`{{REVIEW_LOOP_MAX_CYCLES}}` is replaced with the numeric value of the `review_loop_max_cycles` setting. Substitution runs **after** the conditional blocks are joined, so a placeholder inside a conditional block is only substituted if that block survived.

## `{{SETTINGS:key}}` is a different mechanism

`{{SETTINGS:key}}` looks similar and is **not** part of rule assembly.

- **Where it runs.** Agent prompt text, not rules. It is applied when a subagent prompt is dispatched (`subagent-tool.ts`) and when an async agent prompt is dispatched (`async-agents.ts`). Rules never see it — the rule assembler does not call it.
- **What it does.** It performs a straight textual substitution: `{{SETTINGS:dco,commit_trailer}}` is replaced with a JSON object of the resolved values, for example `{"dco":false,"commit_trailer":false}`. Bare `{{SETTINGS}}` resolves every known key.
- **Unknown keys are silently dropped**, not warned. A key that is not a known setting is skipped and simply absent from the resulting JSON object. This is the opposite of the conditional path, which warns and fails closed.
- **No gating.** It cannot include or exclude text. It only substitutes a value into text that is always present.

The practical distinction: rule conditionals decide *whether a section exists at all*, fail closed on unknown keys, and only work in `rules/*.md`. `{{SETTINGS:}}` decides *what value gets interpolated*, is silent on unknown keys, and only works in agent prompt text.

## Adding or overriding a rule

Create a markdown file in the appropriate directory. For a user-level rule that applies everywhere:

```bash
mkdir -p ~/.pi/agent/rules
cat > ~/.pi/agent/rules/75-my-rule.md << 'EOF'
# My Rule

Instructions for the orchestrator.
EOF
```

For a project-scoped rule:

```bash
mkdir -p /path/to/project/.pi/rules
cat > /path/to/project/.pi/rules/95-my-project-rule.md << 'EOF'
# My Project Rule

Instructions for the orchestrator in this project only.
EOF
```

To **override** a package rule, use its exact filename in the higher layer:

```bash
cp <pi-config>/rules/40-critical-rules.md ~/.pi/agent/rules/40-critical-rules.md
# edit to taste — the package copy is now ignored entirely
```

Copy the original rather than writing a stub. There is no merge: the file you place is the entire rule, and if it is too short the orchestrator loses the behaviour the original described.

A few constraints from the loader worth keeping in mind:

- Keep the file under 128 KB.
- Use a numeric prefix in the range for your layer so ordering stays sensible. The convention is not enforced, but ordering is by filename.
- If you use conditionals, spell the settings key exactly and check it against `settings-keys.json` at the repository root — a typo fails closed and the block silently disappears.
- Prefer the bare `{{IF:key}}` form for feature predicates.

### When changes take effect

Rule files are read from disk on every `before_agent_start` hook, so **editing a rule file does not require a new pi session** — the next agent start picks up the new content.

Settings are cached in memory, but the cache is invalidated by an `mtime` check on the settings files at most once every 30 seconds. So a settings change that gates a rule can take up to roughly 30 seconds to be reflected, and an immediate check may still see the old value. If a rule you just toggled on does not appear, wait and retry rather than restarting.

## Turn-time `AGENTS.md` / `CLAUDE.md` bullet recall

Although project instructions (`AGENTS.md` / `CLAUDE.md`) sit near the top of the system prompt, long sessions and post-compaction transcripts suffer attention decay. Rather than copying `AGENTS.md` into `.pi/memory/` (which creates drift and token bloat), `extensions/orchestrator/agents-md-recall.ts` provides zero-LLM, read-only turn-time recall directly from the nearest project `AGENTS.md` / `CLAUDE.md` (#1975):

- **Single source of truth & instant cache invalidation:** Parses bullet (`- `, `* `) and numbered (`1. `) rules directly from `AGENTS.md` (and `CLAUDE.md` if present, deduplicated, stripping fenced code blocks, HTML comments, markdown tables, and non-bullet prose) with an in-memory cache keyed by file path, mtime, and size. Never writes to `.pi/memory/`.
- **Session-age gate:** Inactive (`0` tokens) on turns `1..10` of a fresh session. Activates only when `turnCount > 10` or immediately after `session_compact` has fired in the session.
- **Strict anti-bloat caps:** Injects **at most 2 matching bullets** and **at most 300 characters total** (`## Project Rules Reminder (AGENTS.md)`) inside the bottom dynamic `orchestrator-turn-context` message so the static system-prompt prefix cache remains untouched. Unrelated prompts fail the normalized IDF-weighted keyword threshold and inject `0` tokens.
- **6-turn deduplication:** Reuses `rules.ts`'s 6-turn dedup window (`CONTEXTUAL_MEMORY_DEDUP_TURNS = 6`, reset on `session_start`, `session_compact`, and `session_tree`) so bullets never repeat on consecutive turns.
- **Session scope:** Active on main interactive sessions and supervised COMS peers (`PI_COMS_SUPERVISED_PEER=1`); skipped (`0` tokens) on subagents (`PI_SUBAGENT_CHILD=1`) and oneshot invocations (`pi -p`, `--print`, `--mode json`).
