# Configuration & Settings

Every key below is declared in `settings-keys.json` at the repository root, which is the source of truth for types, defaults, ranges, and env var names. This page covers the common ones; `settings-keys.json` lists the rest.

## Settings Files

Both settings files use the same name, `pi-config-settings.json` — plain JSON. It is the only settings filename read, project and global; a legacy `pi-config-settings.jsonc` is migrated into it once and then ignored (see [Project Settings Internals](project-settings.html)).

### Project settings file

| Parameter | Type | Default | Description | Effect |
|---|---|---|---|---|
| Path | string | none | `.pi/pi-config-settings.json` in the repository root. | Highest-precedence settings source for the current project. |

```json
{
  "pidash_enable": true,
  "pidash_port": 19190
}
```

### Global settings file

| Parameter | Type | Default | Description | Effect |
|---|---|---|---|---|
| Path | string | none | `~/.pi/pi-config-settings.json` in the current user's home directory. | Fallback settings source for all projects when a key is not overridden by project settings or environment variables. On interactive top-level `session_start`, missing keys from `settings-keys.json` are seeded once with their schema defaults under lock without touching existing keys or malformed files (skipped for subagents, supervised COMS peers, headless sessions, and when no keys are missing). |

```json
{
  "dream_interval_hours": 6,
  "review_loop_enforcement": true
}
```

### Resolution order

| Parameter | Type | Default | Description | Effect |
|---|---|---|---|---|
| Resolution order | ordered list | built-in default last | Settings resolve in this order: nearest project file (walking bottom-to-top from `cwd`) → enclosing ancestor project files → environment variable → global file → default (`global_only` keys skip all project layers and resolve environment variable → global file → default). | Determines which value is used when the same key appears in multiple places. Both plain nested folders and nested git repositories inherit settings from enclosing parent directories on canonical realpaths (with out-of-tree linked worktrees also checking their main checkout root), stopping strictly before `$HOME` and the OS account home directory, any `.pi` directory (`.pi/tmp/`, `.pi/sandboxes/`), OS temp roots, `GIT_CEILING_DIRECTORIES`, and `/`. `outside_cwd_access` applies most-restrictive-wins (`deny > ask > allow`) across global and all enclosing project layers. Writes always target the immediate repository root (`resolveRepoRoot(cwd)/.pi/pi-config-settings.json`) and never mutate enclosing parent projects or global settings. A global value equal to the schema default reports source `D` so badges and `only_overrides` show only real overrides. |

```text
nearest project file -> ancestor project files -> environment variable -> global file -> default
```

### Editing settings without a text editor

| Parameter | Type | Default | Description | Effect |
|---|---|---|---|---|
| `/pi-config-settings` | slash command | none | Opens an interactive settings TUI with a scrollable left category sidebar, cross-category search, and strict Project/Global scope isolation (`Tab`). | Global scope shows and edits strictly Global values (`G` when differing from default, `D` when unset or equal to default — never leaking Project overrides); Project scope shows Project overrides (`P`) plus inherited `E`/`G`/`D` values. |
| `settings_get` | LLM tool (`codemode`, `runtime` namespace) | read-only | Query a single `key`, filter by `category`, or set `only_overrides: true`. | Returns exact effective value, per-scope (`project`/`env`/`global`/`default`) values, active `source` (`P`/`E`/`G`/`D`, or `P+G` for the unioned security list keys — `outside_cwd_allowlist`, `outside_symlinks_cwd_allowlist`, `dangerous_command_allowlist` (project entries trust-gated), `restricted_folders` — whose effective value is the global+project union when both contribute; default-matching global values report `D` and are omitted when `only_overrides: true`), `global_only`, and description. |
| `settings_set` | LLM tool (`model-only`, `destructiveHint: true`) | approval-gated | Update (`action: "set"`) or unset (`action: "reset"`) a setting in `global` or `project` scope. | Validates against `settings-keys.json`, enforces `global_only`, prompts in the local interactive terminal via `ctx.ui.select(..., { blockedKind: "permission" })` (never bridged over unauthenticated browser WebSockets) with a complete un-truncated diff and security banner on protected keys, verifies no concurrent edit occurred before writing, clears paired model keys when providers change, and fails closed in headless/browser/subagent sessions. Direct file edits to `pi-config-settings.json` remain hard-blocked. |

```text
/pi-config-settings
```

Use `/pi-config-settings` (or PiDash's **Settings** drawer tab) when you would rather not guess an env var name or a numeric range — typing immediately searches across all categories. For the internals — source indicators, smart pickers, and how writes are performed — see [Project Settings Internals](project-settings.html).

### Unified settings-mutation authority

Every runtime write to `pi-config-settings.json` — whether from `/pi-config-settings`, `/coms-machines`, `settings_set`, interactive confirmation allowlists, PiDash browser UI (`settings-set`), or `pi-ws-server` RPCs (`machines.{add,import_rex,update,remove,set_enabled,rotate_token,sync}`) — passes through a single authorized mutation interface in `extensions/orchestrator/settings-authority.ts` (`mutateSetting()` / `mutateSettingsTransaction()`).

- **Non-forgeable in-process proof:** Every mutation requires a private-symbol `SettingsMutationProof` minted by an explicit authorization factory (`authorizeInteractiveTuiSettingsMutation`, `authorizeSettingsSetToolMutation`, `authorizeInteractiveConfirmAllowlistMutation`, `authorizePidashServerBrowserRelay`, `authorizePidashBrowserSettingsMutation`, or `authorizeWsHubSettingsMutation`). Low-level writers in `project-settings.ts` are sealed once at startup via `bindSettingsAuthorityWriters()` and are not exported directly; allowlist proofs are strictly scoped to their single confirmed allowlist key (`dangerous_command_allowlist`, `outside_cwd_allowlist`, or `outside_symlinks_cwd_allowlist`).
- **Daemon-internal RPC & browser UI capability proof:** `pi-ws-server` settings-mutating RPCs (`machines.{add,remove,set_enabled,rotate_token,sync}` and `runtime.command` `settings-set`) require a short-lived, action-bound, single-use HMAC-SHA256 `_settingsAuth` proof derived from `~/.pi/agent/.approval-hmac-key` (`0o600`, never exported to `process.env`, and minted only with a verified `SettingsMutationProof`). `pidash-server` additionally requires both a validated same-origin `Origin` header and a RAM-only `HttpOnly; SameSite=Strict` `pidash_ui_session` cookie issued on `GET /` before relaying browser `settings-set` commands. Unauthenticated loopback `/ws/client`, `/ws/peer`, or `/ws/browser` sockets, headless/subagent/supervised-peer sessions, and remote callers fail closed with `forbidden`.
- **Mechanical architecture gate:** `npm run check:arch` rejects any direct, aliased, destructured, or dynamically imported `updateSetting()`, `updateSettingsTransaction()`, `writeSettingsFile()`, `bindSettingsAuthorityWriters()`, or `writeAuthorizedSettingsFile()` call and any direct or computed-path filesystem mutation targeting `pi-config-settings.json(c)` anywhere outside the single settings authority.

## Git & Workflow Keys

### `commit_trailer`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `commit_trailer` | string or `false` | `false` | `PI_COMMIT_TRAILER` | Commit trailer name, or a comma-separated list of trailer names. | Injects a trailer into `git commit` commands when a string value is set. |

> **Note:** A comma-separated string such as `"Assisted-by,Co-authored-by"` is treated as a list of trailer names; the user picks one per session and the choice is reused. The injected value is `<Trailer>: PI (<model-id>)`.

```json
{
  "commit_trailer": "Assisted-by"
}
```

```bash
export PI_COMMIT_TRAILER="Assisted-by"
```

### `allow_push_to_protected_branches`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `allow_push_to_protected_branches` | boolean | `false` | `PI_ALLOW_PUSH_TO_PROTECTED_BRANCHES` | Allows commits and pushes to protected branches. | Disables the protected-branch block in git enforcement. |

```json
{
  "allow_push_to_protected_branches": true
}
```

```bash
export PI_ALLOW_PUSH_TO_PROTECTED_BRANCHES=true
```

### `protected_branches_exclude`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `protected_branches_exclude` | string[] | `[]` | `PI_PROTECTED_BRANCHES_EXCLUDE` | Exact branch names excluded from protected-branch commit and push blocks. | Removes exact trimmed branch names from the protected-branch set checked on `git commit` and `git push` while keeping all other protected branches (such as `main`) blocked (whitespace-only entries are ignored; `allow_push_to_protected_branches: true` supersedes exclusions; detached-HEAD, merged-branch, and merged-PR checks remain active). Follows standard replace-on-override precedence (`nearest project > ancestor project > env > global > default`, matching `allow_push_to_protected_branches`, rather than unioning global and project lists) so repositories can share branch exemptions in `.pi/pi-config-settings.json`. Security-sensitive setting (triggers the protected-key approval warning in `settings_set`). Env var accepts a comma-separated list or a JSON string array. |

```json
{
  "protected_branches_exclude": ["dev"]
}
```

```bash
export PI_PROTECTED_BRANCHES_EXCLUDE="dev"
```

### `use_worktrees`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `use_worktrees` | boolean | `false` | `PI_USE_WORKTREES` | Forces worktree-only branch workflows. | Blocks `git switch` and branch-changing `git checkout`; file restores such as `git checkout -- <path>` still pass. Suggests `git worktree add .worktrees/<name> -b <branch> <main>`. |

```json
{
  "use_worktrees": true
}
```

```bash
export PI_USE_WORKTREES=true
```

### `dco`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `dco` | boolean | `false` | `PI_DCO` | Enables Developer Certificate of Origin signing. | Adds `--signoff` to `git commit` when the flag is not already present. |

```json
{
  "dco": true
}
```

```bash
export PI_DCO=true
```

### `orchestrator_edit_write_block`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `orchestrator_edit_write_block` | boolean | `false` | none | Blocks the top-level orchestrator from calling `edit` and `write` directly. | File changes must be delegated through the `subagent` tool. Subagent child processes are not blocked by this key. |

```json
{
  "orchestrator_edit_write_block": true
}
```

See [Managing Custom Agents](managing-custom-agents.html) for details.

### `enforce_agent_routing`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `enforce_agent_routing` | string (`"off"`, `"overrides"`, `"all"`) | `"overrides"` | `PI_ENFORCE_AGENT_ROUTING` | Mechanically blocks direct top-level orchestrator `bash` invocations for mapped CLI specialists (`test-runner`, `github-expert`, and mutating `git-expert` commands). | `"overrides"` blocks only specialists with a non-null `agent_overrides` entry (provider or model) or whenever `agent_model` is set; `"all"` blocks all mapped CLI specialists regardless of overrides; `"off"` disables mechanical blocking (prompt-only routing). Mutating `git` includes `commit`, `push`, `pull`, `fetch`, `checkout`, `switch`, `merge`, `rebase`, `add`, `reset`, `cherry-pick`, `rm`, `restore`, `revert`, `update-index`, `mv`, `am`, `clean`, and mutating forms of `branch`, `worktree`, `tag`, and `stash`. Read-only `git` commands (`status`, `diff`, `log`, `rev-parse`, `show`, `ls-files`, `branch --show-current`/`-a`/`-l`/`--list`, `worktree list`, `tag -l`/`--list`, `stash list`/`show`), subagent child processes (`PI_SUBAGENT_CHILD=1`), `myk-pi-tools`, `statuspage.py`, `development/deploy-*.sh`, `.dev/deploy-*.sh`, and `enforcement_allowed_commands` entries are never blocked. Note: setting `enforcement_allowed_commands` also restricts memory `run_after` actions to listed commands, so prefer changing `enforce_agent_routing` or `agent_overrides` unless you intentionally want that allowlist. |

```json
{
  "enforce_agent_routing": "overrides"
}
```

```bash
export PI_ENFORCE_AGENT_ROUTING=all
```

## Review & PR Keys

### `comment_signature`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `comment_signature` | boolean | `false` | none | Enables an AI signature on PR comments posted through the review CLI helpers. | Sets the `PI_COMMENT_SIGNATURE` process variable on session start for review tooling to read. |

```json
{
  "comment_signature": true
}
```

See [Automating Code Reviews](automating-code-reviews.html) for details.

### `review_loop_enforcement`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `review_loop_enforcement` | boolean | `false` | `PI_REVIEW_LOOP_ENFORCEMENT` | Enables review-loop enforcement. | Blocks `git commit` until the review state is clean and tests have passed. Also enables the review status UI slot. |

```json
{
  "review_loop_enforcement": true
}
```

```bash
export PI_REVIEW_LOOP_ENFORCEMENT=true
```

See [Automating Code Reviews](automating-code-reviews.html) for details.

### `review_loop_max_cycles`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `review_loop_max_cycles` | integer `1`-`10` | `3` | `PI_REVIEW_LOOP_MAX_CYCLES` | Maximum number of review-loop cycles when review-loop enforcement is enabled. | Caps reviewer re-dispatch count **for the subject under review** — the open PR at its head commit, else the local commit, or the plan/issue a caller names explicitly. A different subject starts counting at 1, and a loop that finishes clean restarts, so the cap can never latch onto unrelated work. Invalid values fall through to the next resolution layer or the default. |

> **Warning:** Accepted values are integers `1` through `10`, or digit strings `"1"` through `"10"`. Values such as `0`, `11`, `"01"`, `"10.0"`, `"1e1"`, and `"inf"` are ignored.

```json
{
  "review_loop_max_cycles": 5
}
```

```bash
export PI_REVIEW_LOOP_MAX_CYCLES=7
```

See [Automating Code Reviews](automating-code-reviews.html) for details.

### `pr_retro_on_merge`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `pr_retro_on_merge` | boolean | `false` | `PI_PR_RETRO_ON_MERGE` | Enables opt-in post-merge PR retrospective triggers. | When `true`, injects the `{{IF:pr_retro_on_merge}}` rule block and watches successful `gh pr merge` completions (bash and `github-expert` subagent) to run the `$0` collector (`scripts/pr-retro-collect.mjs`) and dispatch a read-only background retrospective writing `.pi/data/retros/pr-<N>.md`. Zero prompt tokens and zero runtime overhead when `false`. Manual `/retro [pr-number]` works regardless of this setting. |

```json
{
  "pr_retro_on_merge": true
}
```

```bash
export PI_PR_RETRO_ON_MERGE=true
```

### `advisor_enabled`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `advisor_enabled` | boolean | `false` | `PI_ADVISOR_ENABLED` | Enables the opt-in background read-only advisor/watchdog model. | Defaults to `false` so extra LLM tokens are never spent unless opted in. When `true`, periodically reviews recent transcript deltas in the background with zero tools (read-only) alongside goal resolution status, `ask_user` decisions, open session tasks, and per-turn trigger sources (`human`, `async`, `coms`, `cron`, `system`), and injects a concise hidden course-correction note on the next turn only when it finds a concrete bug, spec drift, or stuck retry loop (silent when clean). When `decision_model_enabled` is also `true`, runs a `needs_advisor_intervention` (`bool`/`noul`, threshold `>= 0.65`) pre-gate over the bounded transcript delta before invoking `advisor_model`: clean turns stay silent in chat and skip the generative call while recording `[decision-model: <provider>/<model> · skip-clean]` attribution in `createLogger("advisor")` logs, `onCheckSettled` summaries, and PiDash skipped-clean / estimated-tokens-saved telemetry; escalated turns or any pre-gate error/timeout fall through seamlessly to the read-only generative `advisor_model` (preserving `tools: undefined`, fail-soft behavior, and `[decision-model: <provider>/<model> · escalate]` attribution in the injected observation banner and telemetry). Always skipped for subagent children (`PI_SUBAGENT_CHILD=1`) and skipped in headless/RPC hosts unless `PI_ADVISOR_ALLOW_HEADLESS=1` is set. Token usage and cost are logged via `createLogger("advisor")`. |

```json
{
  "advisor_enabled": true
}
```

```bash
export PI_ADVISOR_ENABLED=true
```

### `advisor_model`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `advisor_model` | string (`provider/model-id` or `""`) | `""` | `PI_ADVISOR_MODEL` | Explicit `provider/model-id` for the background advisor LLM (for example `google/gemini-2.5-flash` or `anthropic/claude-sonnet-4-5`). | Empty string inherits the active session model. Non-empty values are validated as `provider/model-id` and editable via the fuzzy model picker in `/pi-config-settings`. Invalid or unavailable models fail soft (log warning, never block the session); with `backup_model_failover_enabled`, the check runs on the next model of the [fallback chain](#model-fallback-for-agents-and-internal-operations). |

```json
{
  "advisor_model": "google/gemini-2.5-flash"
}
```

```bash
export PI_ADVISOR_MODEL="google/gemini-2.5-flash"
```

### `advisor_interval_turns`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `advisor_interval_turns` | integer `1`-`50` | `5` | `PI_ADVISOR_INTERVAL_TURNS` | Number of completed turns between scheduled background advisor checkpoints. | Controls watchdog cadence to bound extra token spend. Consecutive error/retry loops (3+ error turns in a row) can also trigger an early check. |

```json
{
  "advisor_interval_turns": 5
}
```

```bash
export PI_ADVISOR_INTERVAL_TURNS=5
```

## Decision Model

All four decision-model settings live in the `Decision Model` category and are editable in both `/pi-config-settings` (terminal TUI) and PiDash `SettingsPanel` (no terminal-only lockout). All input text and question strings are scrubbed by `extensions/shared/chat/chat-redact.ts` before any external call, `provider === "google"` sends Pi's resolved Google key (`auth.json` or `GEMINI_API_KEY`) strictly via the `x-goog-api-key` header (never a query parameter) to `POST https://generativelanguage.googleapis.com/v1beta/decisions`, and all other providers delegate to Pi 1.10's native `ctx.modelRegistry.classify()`. On any error, timeout, missing auth, or misconfiguration, `classifyDecision()` returns `{ ok: false, fallbackReason }` and never throws so consumers fall back to their static code paths.

When `decision_model_enabled: true`, consumers stamp `[decision-model: <provider>/<model>]` attribution on surfaced verdicts (approve/allow, deny/block/warn, escalate, and route suggestions) and record it in logs/telemetry for silent clean advisor skips:

- **2-stage `bash` security (`bash-decision-stage.ts`):** Stage A always runs deterministically at 0 ms (DCO `--signoff`, `Assisted-by:` trailer, `reviews poll` timeout strip, HMAC-SHA256 SQLite grants, allowlists, protected branch/conflict checks, `inContainer`, direct file-tool `realpathSync`, `--no-verify` / exact settings/key guards, and the escaping-symlink map). Stage B makes one bundled 5-question call (`outside_cwd`, `dangerous_command`, `settings_or_restricted`, `blocked_agent_routing`, `remote_script_exec`), honoring Stage-A allowlists/HMAC grants and existing `outside_cwd_access`/`restricted_folders`/`dangerous_command` prompts, and falling back to static Stage B on error or timeout. `secret-obfuscation.ts` and `stream-loop-guard.ts` remain 100% local/static.
- **Indirect prompt-injection scanner (`untrusted-content.ts`):** scans untrusted external tool outputs (`fetch_content`, `web_search`, `source_check`, `get_search_content`, external `mcp__*`, MCP resource tools, and nested untrusted `codemode` results) with `prompt_injection` (`bool`/`noul`), prepending `[⚠️ PROMPT INJECTION DETECTED (confidence=0.XX)]` inside `<untrusted_tool_result>` at `prob >= 0.50` and falling back to static XML fencing on error.
- **External code risk rubric (`external-code-risk.ts`):** `classifyExternalCodeRisk()` pre-screens external scripts, `SKILL.md`, and `postinstall` hooks on a 0–3 scale (`0 = Safe`, `1 = Low`, `2 = Suspicious`, `3 = Malicious`) alongside full `security-auditor` reviews.
- **Background advisor pre-gate (`extensions/orchestrator/advisor.ts`):** runs a single-prefill `needs_advisor_intervention` pre-gate (`>= 0.65`) over the bounded transcript delta so clean intervals stay silent in chat while recording skipped clean turns, estimated tokens saved, and `[decision-model: <provider>/<model> · skip-clean]` attribution in logs and PiDash telemetry, falling back seamlessly to `advisor_model` on escalation (stamping `[decision-model: <provider>/<model> · escalate]`) or error.
- **Specialist agent intent router (`extensions/orchestrator/agent-router.ts`):** dynamically classifies task intent against discovered specialist agents (excluding internal reviewers) to wire non-blocking routing telemetry and hints without ever overriding explicit agent or model choices.

Live config, runtime counters (including `bashCalls`, `bashBlocks`, `bashFallbacks`, `injectionScans`, `injectionDetections`, and `injectionFallbacks`), advisor pre-gate savings (`advisorPreGate`), and agent router telemetry (`agentRouter`) are exposed on read-only `GET /api/decision-model` and summarized on `/api/settings` and `/api/security` without leaking API keys or raw inputs.

### `decision_model_enabled`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `decision_model_enabled` | boolean | `false` | `PI_DECISION_MODEL_ENABLED` | Enables the opt-in unified decision-model classifier client. | Defaults to `false` so zero external classifier requests or extra tokens are spent unless explicitly enabled. |

```json
{
  "decision_model_enabled": true
}
```

```bash
export PI_DECISION_MODEL_ENABLED=true
```

### `decision_model_provider`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `decision_model_provider` | string | `""` | `PI_DECISION_MODEL_PROVIDER` | Provider name for decision-model classification (for example `google`, `openrouter`, `opencode`, `openai`, `typesafe`). | Leading/trailing whitespace is trimmed. Selectable from the provider picker in `/pi-config-settings` and PiDash `SettingsPanel`; changing it automatically clears `decision_model_id` in the same scope. `google` routes to Google's Decisions REST endpoint with `x-goog-api-key`; other providers delegate to `ctx.modelRegistry.classify()`. Empty string causes a clean `unconfigured` fallback. |

```json
{
  "decision_model_provider": "google"
}
```

```bash
export PI_DECISION_MODEL_PROVIDER="google"
```

### `decision_model_id`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `decision_model_id` | string | `""` | `PI_DECISION_MODEL_ID` | Classifier model identifier (for example `gemini-decision-2`, `google/gemini-decision-2`, `gpt-6-luna`, `jev-latest`). | Leading/trailing whitespace is trimmed. Selectable from the provider-filtered model picker in `/pi-config-settings` and PiDash `SettingsPanel` (populated from classifier models plus Google's `gemini-decision-2` with custom model ID entry, falling back to text input when a non-Google provider has no matching classifier models). With `provider === "google"`, an optional leading `google/` prefix is stripped before calling the Decisions REST API. Empty string causes a clean `unconfigured` fallback. |

```json
{
  "decision_model_id": "gemini-decision-2"
}
```

```bash
export PI_DECISION_MODEL_ID="gemini-decision-2"
```

### `decision_model_timeout_ms`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `decision_model_timeout_ms` | integer `500`-`30000` | `2500` | `PI_DECISION_MODEL_TIMEOUT_MS` | Request timeout in milliseconds enforced via `AbortController` before falling back to static code paths. | Bounds worst-case decision-model latency; timeouts record a fallback counter increment and return `{ ok: false, fallbackReason: "timeout" }`. |

```json
{
  "decision_model_timeout_ms": 2500
}
```

When Google reports that the billing account is over its spending cap, requests with that key are skipped for five minutes and the
same fallback is used right away. After you raise the cap, the decision model is used again within that time.

```bash
export PI_DECISION_MODEL_TIMEOUT_MS=2500
```

## Provider Registration & Model Routing

### `agent_provider`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `agent_provider` | string | `""` | none | Default provider for subagents. | Used when a per-agent override and agent frontmatter do not provide a provider. |

```json
{
  "agent_provider": "google"
}
```

### `agent_model`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `agent_model` | string | `""` | none | Default model ID for subagents. | Used when a per-agent override and agent frontmatter do not provide a model. |

```json
{
  "agent_model": "cursor:cursor-grok-4.5-high-fast"
}
```

### `agent_overrides`

`agent_overrides` applies to **all discovered agents** — bundled agents as well as custom user (`~/.pi/agent/agents/`) and project (`.pi/agents/`) agents, keyed by the agent's `name:` frontmatter.

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `agent_overrides` | object | `{}` | none | Per-agent provider, model, and thinking level overrides. | Highest-precedence settings layer for subagent model and thinking routing across bundled and custom user/project agents. |
| `provider` | string or `null` | inherited | none | Provider override for a named agent. | `null` skips frontmatter and `agent_provider`, inheriting the parent provider directly. |
| `model` | string or `null` | inherited | none | Model override for a named agent. | `null` skips frontmatter and `agent_model`, inheriting the parent model directly. |
| `thinking` | `"off" \| "minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "max"` or `null` | inherited | none | Thinking level override passed via `--thinking` when spawning the subagent. | `null` skips `thinking:` frontmatter and inherits the parent session's active thinking level (clamped to the target model's supported levels). If the configured level is unsupported by the resolved target model (for example `xhigh`/`max` on a model without those levels, or a reasoning level on a non-reasoning model), Pi logs a structured `subagent` warning and falls back to the parent session's active thinking level clamped to the target model's supported levels (or omits `--thinking` when no target model metadata or parent thinking level is available). |

| Resolution priority | Model / Provider | Thinking level |
|---|---|---|
| 1 | Explicit call override (`subagent(model=...)` — gated when overriding a non-null `agent_overrides[name]` provider/model) | `agent_overrides[name].thinking` (`null` → inherit parent session) |
| 2 | `agent_overrides[name]` (`null` → parent) | Agent frontmatter (`thinking`) |
| 3 | Agent frontmatter (`provider`, `model`) | Parent session active thinking level (clamped to target model) |
| 4 | `agent_provider` / `agent_model` | — |
| 5 | Parent session provider/model | — |

```json
{
  "agent_provider": "google",
  "agent_model": "gemini-2.5-pro",
  "agent_overrides": {
    "debugger": {
      "provider": null,
      "model": null,
      "thinking": null
    },
    "reviewer": {
      "provider": "anthropic",
      "model": "claude-sonnet",
      "thinking": "high"
    },
    "my-custom-agent": {
      "thinking": "low"
    }
  }
}
```

> **Note:** When `agent_overrides[name]` sets a non-null `provider` or `model` and a `subagent` call supplies a different explicit `model` (single, `tasks[]`, or `chain[]`, sync or async), interactive TUI sessions prompt with **Allow once**, **Allow for this session** (scoped per `(agent, provider/model)`, cleared on `/forget-approvals` and session reset/switch), **Use configured override instead**, or **Deny** (AFK defers cleanly). Headless/non-TUI sessions fail closed. Calls omitting `model`, matching the configured override, or targeting agents with no non-null provider/model override pass through without prompting.

See [Managing Custom Agents](managing-custom-agents.html) for details.

### `vertex_claude_1m`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `vertex_claude_1m` | boolean | `false` | `VERTEX_CLAUDE_1M` | Registers the Vertex AI Claude models with their 1M-token context window. | Sets `VERTEX_CLAUDE_1M=true` in the process environment on session start, so the Vertex Claude provider advertises the extended context instead of the standard one. |

```json
{
  "vertex_claude_1m": true
}
```

```bash
export VERTEX_CLAUDE_1M=true
```

See [Vertex Claude Provider](vertex-claude-provider.html) for details.

### `claude_sdk_enabled`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `claude_sdk_enabled` | boolean | `true` | `PI_CLAUDE_SDK_ENABLED` | Offers the models of your Claude plan as `claude-sdk/<model>`. | Only does something when `claude` is installed. `false` stops the login check and the one-time SDK download. Takes effect after `/reload`. See [Claude Agent SDK Provider](claude-sdk-provider.html). |

```json
{
  "claude_sdk_enabled": false
}
```

### `backup_model_failover_enabled`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `backup_model_failover_enabled` | boolean | `false` | `PI_BACKUP_MODEL_FAILOVER_ENABLED` | Enables opt-in automatic failover to `backup_models` on transient pre-stream provider errors. | Strictly disabled by default (zero behavior change when `false`). When `true` and `backup_models` is non-empty, retries transient pre-stream provider errors (HTTP 408/429/5xx, rate limits, quota/overload, connection/timeout failures) that occur before any assistant text, thinking, or tool call starts streaming. Never retries mid-stream and never fails over on genuine context-window overflow. |

```json
{
  "backup_model_failover_enabled": true
}
```

```bash
export PI_BACKUP_MODEL_FAILOVER_ENABLED=true
```

### `backup_models`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `backup_models` | string[] | `[]` | `PI_BACKUP_MODELS` | Ordered list of `provider/model-id` backup candidates used when `backup_model_failover_enabled` is `true`. | Evaluated in configured order. Skips models unavailable in the registry (or missing auth), skips text-only models when the conversation contains images, skips candidates whose `contextWindow` cannot fit the estimated context strictly below 90%, and clamps thinking level safely for the selected backup model (without overwriting saved per-model thinking preferences). Interactive sessions display a warning notification on failover; structured events (`backup_model_failover_selected`, `backup_model_failover_skipped`, `backup_model_failover_exhausted`) log under `providers`. |

In `/pi-config-settings`, press `Enter` on `＋ add model`, then pick a provider and one of its models. Repeat to add more. `Enter` on an entry changes it and `d` deletes it. For a model that is not in the list, choose `(type provider/model-id…)` in the provider list.

```json
{
  "backup_model_failover_enabled": true,
  "backup_models": [
    "anthropic/claude-sonnet-4-5",
    "google/gemini-2.5-pro",
    "openai/gpt-4o"
  ]
}
```

```bash
export PI_BACKUP_MODELS="anthropic/claude-sonnet-4-5,google/gemini-2.5-pro"
```

### `backup_model_failover_cooldown_minutes`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `backup_model_failover_cooldown_minutes` | int | `10` | `PI_BACKUP_MODEL_FAILOVER_COOLDOWN_MINUTES` | Minutes to stay on a backup model after failover before automatically returning to the original primary model on the next turn (`0`–`1440`). | When `> 0`, once the cooldown elapses after switching to a backup model, the next turn checks availability, image capability, and `< 90%` context-window fit on the original primary model and switches back (restoring clamped thinking level and notifying interactive TUI sessions). Set to `0` to stay on the backup model (sticky) for the rest of the session. Explicit manual model switches cancel pending auto-return. |

```json
{
  "backup_model_failover_cooldown_minutes": 10
}
```

```bash
export PI_BACKUP_MODEL_FAILOVER_COOLDOWN_MINUTES=10
```

### `job_first_response_timeout_seconds`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `job_first_response_timeout_seconds` | int | `120` | `PI_JOB_FIRST_RESPONSE_TIMEOUT_SECONDS` | How long an agent or internal operation waits for the first output of its model (`0`–`3600`). | After this time the job starts again on the next model of the [fallback chain](#model-fallback-for-agents-and-internal-operations). Text, thinking and tool calls all count as output. `0` waits for the provider's own timeout. Needs `backup_model_failover_enabled`. |

```json
{
  "job_first_response_timeout_seconds": 120
}
```

```bash
export PI_JOB_FIRST_RESPONSE_TIMEOUT_SECONDS=120
```

### Model fallback for agents and internal operations

With `backup_model_failover_enabled: true`, work that can have its own model tries these models in order:

1. Its own model, for example from `agent_overrides`, `internal_operations_model`, `advisor_model` or `decision_model_id`
2. The current model of the main session
3. `backup_models`, in order

Models without a login are left out of steps 2 and 3.

| Work | Moves to the next model when | Good to know |
|---|---|---|
| Agents, cron workers, and dreaming | The provider or model is unknown, the login is missing, the provider returns an error, or nothing arrives within `job_first_response_timeout_seconds` | The job starts again from its prompt. The result says which model it ran on and why. |
| Advisor | The model is unavailable, returns an error, or does not answer in time | The observation says which model it came from and why. A call that keeps running after its time limit ends the check, so two calls never run at once. |
| Decision model | The model is unavailable or returns an error | Only entries that are decision models themselves can take over; chat models cannot. All attempts share `decision_model_timeout_ms`. The static rules stay the last step. |

A job never changes models after it produced output or ran a tool, so no work is done twice. An empty answer and a prompt that is too long for the model also count as a failure, because a later model may have more room.

> **Tip:** Put models from another provider in `backup_models`. When the job's own model and all backups use one provider, only the main session model is left if that provider is down.

## Dashboard & UI Keys

### `pidash_enable`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `pidash_enable` | boolean | `true` | `PI_PIDASH_ENABLE` | Enables the global dashboard extension. | Controls `/pidash` availability and daemon connection behavior. |

> **Note:** Environment values `false`, `0`, `no`, and `off` disable pidash.

```json
{
  "pidash_enable": false
}
```

```bash
export PI_PIDASH_ENABLE=false
```

### `pidiff_enable`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `pidiff_enable` | boolean | `true` | `PI_PIDIFF_ENABLE` | Enables the diff viewer extension. | Controls `/pidiff` availability and per-project diff server startup. |

> **Note:** Environment values `false`, `0`, `no`, and `off` disable pidiff.

```json
{
  "pidiff_enable": false
}
```

```bash
export PI_PIDIFF_ENABLE=off
```

### `pidash_port`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `pidash_port` | integer | `19190` | `PI_PIDASH_PORT` | HTTP and WebSocket port for pidash. | Sets the port used when spawning or reconnecting to the pidash daemon. |

> **Warning:** Only integer values in the range `1`-`65535` are accepted. Invalid values fall back to the next resolution layer or the default.

```json
{
  "pidash_port": 19191
}
```

```bash
export PI_PIDASH_PORT=19191
```

See [Using the Web Dashboard](using-the-web-dashboard.html) for details.

### `pidash_bind`, `pidiff_bind`, and `statuspage_bind`

| Parameter | Type | Default | Environment variable | Scope | Description |
|---|---|---|---|---|---|
| `pidash_bind` | string | `"127.0.0.1"` | `PI_PIDASH_BIND` | Global-only | Listen address for `pidash-server.ts` (IPv4, IPv6, or wildcard such as `127.0.0.1`, `0.0.0.0`, `::1`, `::`, or a specific interface IP). |
| `pidiff_bind` | string | `"127.0.0.1"` | `PI_PIDIFF_BIND` | Global-only | Listen address for `pidiff-server.ts` (`--bind` / `PI_PIDIFF_BIND`). `/ws/pi` and Podman bridge registration stay strictly loopback-only. |
| `statuspage_bind` | string | `"127.0.0.1"` | `PI_STATUSPAGE_BIND` | Global-only | Listen address for `statuspage_server.py` (`--bind` / `PI_STATUSPAGE_BIND`). Applies uniformly across all `GET`/`POST`/`DELETE` routes with anti-DNS-rebinding `Host` and same-origin `Origin` checks. |

> **Warning:** Only valid IPv4/IPv6/wildcard addresses (no whitespace or control characters) are accepted. All three keys are `global_only` (stored in `~/.pi/pi-config-settings.json`, ignored in project scope) and default to `"127.0.0.1"`. Changes to `pidash_bind`, `pidiff_bind`, `statuspage_bind`, `pidash_port`, `statuspage_port`, or enable flags via `/pi-config-settings` or `settings_set` auto-apply live immediately (restarting the affected daemon on the new bind/port and refreshing the footer QR tooltip without requiring `/reload`; skipped inside headless/subagent/supervised child sessions). When bound non-loopback, browser UI and read-only clients are accepted without hardcoded IP-range scoping, and hovering `pi-dash`, `pi-diff`, or `status` in the TUI footer renders a scannable QR code pointing to the reachable URL.

```json
{
  "pidash_bind": "0.0.0.0",
  "pidiff_bind": "127.0.0.1",
  "statuspage_bind": "127.0.0.1"
}
```

### `pi_ws_port`, `pi_ws_bind`, `pi_ws_hub_token`, `pi_ws_remote_url`, `pi_ws_remote_token`, `remote_machines_enabled`, `remote_machines`, and `remote_peer_hub_lease_seconds`

| Parameter | Type | Default | Environment variable | Scope | Description |
|---|---|---|---|---|---|
| `pi_ws_port` | integer | `19192` | `PI_WS_PORT` | Project | HTTP and WebSocket port for the `pi-ws-server` control-plane hub daemon. |
| `pi_ws_bind` | string | `"127.0.0.1"` | `PI_WS_BIND` | Global-only | Listen address for `pi-ws-server.ts` (IPv4, IPv6, or wildcard such as `127.0.0.1`, `0.0.0.0`, `::1`, `::`, or a specific interface IP). Rex supports scoped-auth `rex forward share` reverse tunneling even when loopback. |
| `pi_ws_hub_token` | string | `""` (auto-generated once) | `PI_WS_HUB_TOKEN` | Global-only | Reusable static hub bearer token accepted by `pi-ws-server` `/ws/peer` ONLY (never HTTP routes or `/ws/client`) for zero-registration remote Pi connections. Auto-generated once on first `pi-ws-server` startup or machine setup and persisted to `~/.pi/pi-config-settings.json` (`0o600`), or user-settable to any custom non-whitespace string. Viewable & copyable locally in `/pi-config-settings`, `/coms-machines`, and loopback PiDash; redacted/omitted on non-loopback HTTP requests and LLM tools including `/pi-ws status` / `daemon_manage`, which only report whether the token is configured. |
| `pi_ws_remote_url` | string | `""` | `PI_WS_REMOTE_URL` | Global-only | Remote `pi-ws-server` WebSocket hub URL (`ws://` or `wss://`, no embedded credentials). Auto-provisioned by `/coms-machines` via Rex or set manually. When set, Pi connects directly as a `/ws/peer` in remote-hub mode and skips spawning all local daemons. |
| `pi_ws_remote_token` | string (secret) | `""` | `PI_WS_REMOTE_TOKEN` | Global-only | Bearer token used to authenticate to `pi_ws_remote_url` (set to the hub's `pi_ws_hub_token` or a per-machine token). Auto-provisioned by `/coms-machines` via Rex. Masked in logs, `settings_get`, and `GET /api/settings`. |
| `remote_machines_enabled` | boolean | `false` | `PI_REMOTE_MACHINES_ENABLED` | Global-only | Master enable toggle for the Rex-powered remote machine pool — gates Rex peer spawning (`coms_peer_spawn(..., machine)`), `/coms-machines`, remote machine pool RPCs on `pi-ws-server`, and remote `/ws/peer` machine / static hub-token authentication. Requires `rex server` on both the local hub and remote machines (`rex server` brings the `rex` CLI itself). When `false` (default), all of these fail closed with an actionable enable hint. |
| `remote_machines` | array of machine records | `[]` | — | Global-only | Explicit remote machine pool managed strictly via **Rex** and **rootless Podman** (`/coms-machines`, PiDash **Remote Machines**, `coms_peer_spawn(..., machine)`). Remote machines are 100% Rex-only and 100% Podman-only (`backend: "podman"` only — unsandboxed native remote peers are rejected fail-closed; remote hosts require only `rex server` + `podman`, zero host Node/Pi/Git/npm dependencies). Opening `/coms-machines`, Settings → **Remote Machines**, or PiDash **Remote Machines** automatically discovers and imports remote-only Rex hosts (`rex hosts list --json` / `hosts.list` fallback, excluding local/loopback/unix-socket/this-machine entries) as `enabled: false` (`maxPeers: 2`) without duplicating them back into Rex or deleting user-owned Rex hosts on remove; adding a duplicate via `machines.add` fails closed when the machine already exists in Rex. Stores `alias`, `host`, `port`, `user`, `backend` (`"podman"`), `maxPeers`, `enabled`, optional `identityFile` / `verifySourceIp` / Rex import metadata (`rexId`, `rexHostId`, `rexImported`), and `tokenHash` (`sha256:<64-hex>` only — raw tokens are rejected; `tokenHash` is masked in `/api/settings` and omitted from `GET /api/machines`). |
| `remote_peer_hub_lease_seconds` | integer `>= 0` | `0` | `PI_REMOTE_PEER_HUB_LEASE_SECONDS` | Global-only | Seconds an idle remote Podman peer tolerates an unreachable `pi-ws-server` hub before self-terminating. `0` (default) disables the hub-disconnect kill watchdog so remote peers survive hub-host sleep, suspend, or reboot indefinitely, buffer completed replies locally, and re-adopt automatically on reconnect until explicitly stopped via `coms_peer_kill`. Any positive integer arms the idle-orphan watchdog with that timeout (busy peers are never killed mid-task). On loopback-bound hubs, `pi-ws-server` automatically recreates scoped `rex forward share` tunnels on restart and refreshes `$PI_CODING_AGENT_DIR/ws-hub-endpoint.json` so surviving remote peers reconnect automatically. |

> **Note:** Only valid IPv4/IPv6/wildcard addresses (no whitespace or control characters) are accepted for `pi_ws_bind`, which is `global_only` (stored in `~/.pi/pi-config-settings.json`, ignored in project scope). Changing either key via `/pi-config-settings` or `settings_set` auto-restarts the `pi-ws-server` daemon on the new port/bind in interactive sessions. See [Daemon and WebSockets](daemon-and-websockets.html) for the hub's endpoints and token auth.

> **Note:** `remote_machines_enabled`, `remote_machines`, `remote_peer_hub_lease_seconds`, `pi_ws_hub_token`, `pi_ws_remote_url`, and `pi_ws_remote_token` live in the dedicated **Remote Machines** section of `/pi-config-settings` and PiDash Settings (all global-only), while `pi_ws_port` and `pi_ws_bind` remain in the **Dashboard** section.

```json
{
  "pi_ws_port": 19192,
  "pi_ws_bind": "127.0.0.1"
}
```

### `statuspage_refresh_interval_minutes`

| Parameter | Type | Default | Environment variable | Scope | Description |
|---|---|---|---|---|---|
| `statuspage_refresh_interval_minutes` | integer `0`-`1440` | `10` | `PI_STATUSPAGE_REFRESH_INTERVAL_MINUTES` | Global-only | Interval in minutes for automatic zero-LLM Status Page background refresh (`0` disables auto-refresh). |

> **Note:** Stored globally in `~/.pi/pi-config-settings.json` (ignored in project scope). Changes via `/pi-config-settings` or `settings_set` hot-reload live inside the running `statuspage_server.py` daemon with zero restart (`10 -> 0` disables immediately, `0 -> N` arms immediately, and shortening an interval runs immediately if overdue) and update open browser tabs via SSE (`auto_refresh` event). Passing `--refresh-interval-minutes` or `PI_STATUSPAGE_REFRESH_INTERVAL_MINUTES` explicitly locks the interval for that daemon process.

```json
{
  "statuspage_refresh_interval_minutes": 10
}
```

```bash
export PI_STATUSPAGE_REFRESH_INTERVAL_MINUTES=0
```

### `pidiff_daemon_startup_timeout_s`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `pidiff_daemon_startup_timeout_s` | integer `10`-`300` | `60` | `PI_PIDIFF_DAEMON_STARTUP_TIMEOUT_S` | Seconds to wait for the pidiff diff server to accept connections. | Bounds the startup probe after a spawn or reconnect; once it elapses, pidiff gives up on that attempt instead of hanging the caller. Raise it on slow machines or busy containers. |

> **Warning:** Only integer values in the range `10`-`300` are accepted. Invalid values fall back to the next resolution layer or the default.

```json
{
  "pidiff_daemon_startup_timeout_s": 120
}
```

```bash
export PI_PIDIFF_DAEMON_STARTUP_TIMEOUT_S=120
```

### `pidiff_stale_lock_timeout_ms`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `pidiff_stale_lock_timeout_ms` | integer | `60000` | `PI_PIDIFF_STALE_LOCK_TIMEOUT_MS` | Timeout for a stale pidiff spawning lockfile (ms). | If a previous pidiff process died while holding the spawn lock, the lock is treated as abandoned after this long and the next spawn may proceed. 60 seconds. |

```json
{
  "pidiff_stale_lock_timeout_ms": 60000
}
```

```bash
export PI_PIDIFF_STALE_LOCK_TIMEOUT_MS=60000
```

## Code Map Keys

### `trail_enable`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `trail_enable` | boolean | `true` | `PI_TRAIL_ENABLE` | Enables the local Trail-code map integration. | Adds the map-first `trail_*` tools to main agents and to every subagent's toolset, so agents look code up in the map before grepping. In a worktree the setting is inherited from the main checkout when the worktree has no `.pi` settings file. Requires the `trail` binary on `PATH`; without it the tools are absent. |

```json
{
  "trail_enable": true
}
```

```bash
export PI_TRAIL_ENABLE=true
```

## Background & Async Keys

### `dream_auto_enable`

| Parameter | Type | Default | Environment variable | Description | Effect |
| --- | --- | --- | --- | --- | --- |
| `dream_auto_enable` | bool | `true` | `PI_DREAM_AUTO_ENABLE` | Enable automatic background memory dreaming (periodic + session end). | When `false`, skips periodic and session-quit dreaming passes. |

```json
{
  "dream_auto_enable": true
}
```

```bash
export PI_DREAM_AUTO_ENABLE=false
```

### `dream_interval_hours`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `dream_interval_hours` | number | `3` | `PI_DREAM_INTERVAL_HOURS` | Interval between automatic dream passes. | Controls how frequently background memory consolidation is scheduled. |

```json
{
  "dream_interval_hours": 6
}
```

```bash
export PI_DREAM_INTERVAL_HOURS=6
```

See [Background Memory Consolidation (Dreaming)](background-dreaming.html) for details.

### Memory tuning keys

These keys tune the memory system's budgets and similarity gates (issue #915).
All defaults match the pre-setting hardcoded values.

| Parameter | Type | Default | Environment variable | Description |
|---|---|---|---|---|
| `memory_token_budget` | number | `1700` | `PI_MEMORY_TOKEN_BUDGET` | Token budget for the situation report injected into the system prompt. |
| `memory_inject_similarity` | number | `0.65` | `PI_MEMORY_INJECT_SIMILARITY` | Vector similarity threshold for contextual memory auto-injection. |
| `memory_near_duplicate_threshold` | number | `0.9` | `PI_MEMORY_NEAR_DUPLICATE_THRESHOLD` | Similarity above which `memory_add` reinforces an existing entry instead of adding. |
| `memory_conflict_similarity` | number | `0.55` | `PI_MEMORY_CONFLICT_SIMILARITY` | Similarity floor for contradiction candidates in the conflict gate. |
| `memory_max_active_entries` | int | `40` | `PI_MEMORY_MAX_ACTIVE_ENTRIES` | Total cap on active entries applied during rebuild. |

```json
{
  "memory_token_budget": 2000,
  "memory_inject_similarity": 0.7
}
```

See [Memory Architecture](memory-architecture.html) for what each gate does.

### `internal_operations_provider`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `internal_operations_provider` | string | `""` | `PI_INTERNAL_OPERATIONS_PROVIDER` | Optional provider override for background internal operations (dreaming). | When set together with `internal_operations_model`, overrides the session model used by dreaming. |

```json
{
  "internal_operations_provider": "openai"
}
```

```bash
export PI_INTERNAL_OPERATIONS_PROVIDER=openai
```

### `internal_operations_model`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `internal_operations_model` | string | `""` | `PI_INTERNAL_OPERATIONS_MODEL` | Model ID paired with `internal_operations_provider`. | When set together with `internal_operations_provider`, overrides the session model used by dreaming. |

```json
{
  "internal_operations_model": "gpt-5.4"
}
```

```bash
export PI_INTERNAL_OPERATIONS_MODEL=gpt-5.4
```

> **Note:** Both `internal_operations_provider` and `internal_operations_model` must be set together to override the session model for background dreaming. Cron jobs use the worker's normal model resolution chain (`agent_overrides`, frontmatter, `agent_provider`/`agent_model`) unless pinned via `/cron`.

See [Background Memory Consolidation (Dreaming)](background-dreaming.html) for details.

### `sync_agent_max_seconds`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `sync_agent_max_seconds` | integer `10`-`300` | `60` | `PI_SYNC_AGENT_MAX_SECONDS` | Estimated runtime at which a subagent must be dispatched asynchronously. | A sync `subagent` call whose effective `estimatedSeconds` (single estimate, max parallel estimate, or summed chain estimate) meets or exceeds this limit—or exceeds it with the active overrun penalty—automatically promotes to async when async delivery is supported (and rejects with "Use async: true instead." in non-async/oneshot runtimes). The same limit scales the parallel and chain fan-out timeouts. |

> **Warning:** Only integer values in the range `10`-`300` are accepted. Invalid values fall back to the next resolution layer or the default.

```json
{
  "sync_agent_max_seconds": 120
}
```

```bash
export PI_SYNC_AGENT_MAX_SECONDS=120
```

### `async_poll_interval_ms`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `async_poll_interval_ms` | integer `500`-`30000` | `3000` | `PI_ASYNC_POLL_INTERVAL_MS` | How often the async agent poller re-reads job state. | Sets the cadence of the status sweep that refreshes the async widget, delivers completed results, and drops finished jobs older than 30 seconds. Lower values track jobs more closely at the cost of more frequent settings reads. |

> **Warning:** Only integer values in the range `500`-`30000` are accepted. Invalid values fall back to the next resolution layer or the default.

```json
{
  "async_poll_interval_ms": 5000
}
```

```bash
export PI_ASYNC_POLL_INTERVAL_MS=5000
```

### `async_phantom_timeout_ms`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `async_phantom_timeout_ms` | integer `5000`-`120000` | `30000` | `PI_ASYNC_PHANTOM_TIMEOUT_MS` | Grace period before an async job with no status file is declared dead. | Once it elapses the job is failed with "Agent process timed out — no status file" and that job's failure is delivered on its own, without waiting for any other job. While the worker PID is still alive, the same window suppresses the failure. |

> **Warning:** Only integer values in the range `5000`-`120000` are accepted. Invalid values fall back to the next resolution layer or the default.

```json
{
  "async_phantom_timeout_ms": 60000
}
```

```bash
export PI_ASYNC_PHANTOM_TIMEOUT_MS=60000
```

See [Running Background Agents and Scheduled Tasks](async-agents-and-cron.html) for details.

## Provider Stream Logging

### `log_providers`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `log_providers` | string | `info` | `PI_LOG_PROVIDERS` | Log level for the provider diagnostics namespace. | Logs provider HTTP 4xx/5xx responses at `warn` by default. Set to `debug` to also capture every parsed `provider_stream_event` chunk for stream-level diagnosis. |

```bash
export PI_LOG_PROVIDERS=debug
```

`registerProviderStreamLog` writes to `~/.pi/logs/providers/<session-id>/main.log` under a `[provider-stream]` prefix and redacts credential-shaped fields. Via `after_provider_response`, it logs provider HTTP 4xx/5xx error responses and safe retry headers (`retry-after`, `x-request-id`, `cf-ray`) at `warn` level, which is active at the default `info` setting. Chunk-level `provider_stream_event` logging runs on every parsed chunk, so that hook stays gated behind `log_providers: "debug"` and adds no overhead at the default level.

Every other `log_<module>` key follows the same shape — `log_pidash`, `log_pidiff`, `log_coms`, `log_subagent`, `log_dreaming`, `log_enforcement`, `log_trail`, and others — with env vars `PI_LOG_<MODULE>` and default `info`. The remaining module log levels are listed in [Module File Logging](#module-file-logging) below.

## Safety Enforcement Keys

### `enforcement_sleep_threshold_s`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `enforcement_sleep_threshold_s` | integer `1`-`300` | `60` | `PI_ENFORCEMENT_SLEEP_THRESHOLD_S` | Longest `sleep` allowed in a single foreground command. | A standalone `bash` command sleeping longer than this is blocked with a message pointing at `async: true`. Only enforced when the parent session provider supports async LLM calls. |

```json
{
  "enforcement_sleep_threshold_s": 30
}
```

```bash
export PI_ENFORCEMENT_SLEEP_THRESHOLD_S=30
```

### `enforcement_loop_sleep_threshold_s`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `enforcement_loop_sleep_threshold_s` | integer `1`-`300` | `60` | `PI_ENFORCEMENT_LOOP_SLEEP_THRESHOLD_S` | Longest `sleep` allowed inside a `while`/`for`/`until` loop. | A polling loop whose `sleep` exceeds this is blocked, forcing polling and monitoring work into an async subagent instead of tying up the session. Only enforced when the parent session provider supports async LLM calls. |

```json
{
  "enforcement_loop_sleep_threshold_s": 10
}
```

```bash
export PI_ENFORCEMENT_LOOP_SLEEP_THRESHOLD_S=10
```

### `enforcement_allowed_commands`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `enforcement_allowed_commands` | string | `""` | `PI_ENFORCEMENT_ALLOWED_COMMANDS` | Comma-separated bash commands exempt from enforcement blocking. | A listed command bypasses the guards that would otherwise block it. Empty means no exemptions. |

```json
{
  "enforcement_allowed_commands": "sleep 5, ls -la"
}
```

```bash
export PI_ENFORCEMENT_ALLOWED_COMMANDS="sleep 5,ls -la"
```

> **Warning:** this is an exemption list for the enforcement guards. Anything added here runs past them, so keep it as narrow as the task allows.

### `restricted_folders`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `restricted_folders` | string list | `[]` | none (settings file only) | Folder paths that always require explicit user approval before access. | Any `read`, `write`, `edit`, `grep`, `find`, `ls` targeting inside a listed folder — or `bash` running with its working directory (`cwd` / `cd` / `pushd`) inside one — prompts via `ui-bridge` (`blockedKind: "permission"`). Paths expand `~`, resolve relative segments against `cwd`, resolve symlinks (including symlinked parents and dangling symlinks), and match on strict path boundaries (`/a/foo` never matches `/a/foobar`). Global and project lists are unioned so a project settings file cannot weaken global restrictions. Agent tools and browser settings writes are blocked from modifying `restricted_folders`. Sync and async subagents spawned by an interactive TUI parent bridge confirmation prompts to the parent UI (TUI, PiDash, Discord); headless parents, background workers (`fireAndForget`/cron/dream/`pr-retro`), and AFK parents fail closed (deny). |

Approval choices:

- **Deny** — block the tool call (also the default on cancel/Esc or headless sessions).
- **Approve Once** — allow this single call without caching.
- **Approve File (this session / persistent)** — allow exact canonical path for the current session (survives `/reload`, cleared on shutdown) or persistently in `.pi/data/state.db` (`restricted_folder_approvals`).
- **Approve Directory — direct children only (this session / persistent)** — allow the directory and its direct children only (never recursive grandchildren), stored in session memory or `.pi/data/state.db`.

Run `/forget-approvals` (or `/forget-approvals session` / `/forget-approvals persistent`) to clear cached grants.

```json
{
  "restricted_folders": ["~/.ssh", "~/.aws", "secrets/prod"]
}
```

### `outside_cwd_access`, `outside_cwd_allowlist`, and `outside_symlinks_cwd_allowlist`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `outside_cwd_access` | `"allow"` \| `"ask"` \| `"deny"` | `"allow"` | `PI_OUTSIDE_CWD_ACCESS` | Control access to paths outside the current working directory (`cwd`). | Global and project layers use **most-restrictive-wins** (`deny > ask > allow`) so a cloned repo's `.pi/pi-config-settings.json` cannot weaken a stricter global setting. Agent-edit protected (editable in `/pi-config-settings` and PiDash Settings). Enforced at the tool layer across all platforms: guards `read`, `write`, `edit`, `grep`, `find`, `ls`, `bash` (explicit path arguments), `subagent` (`cwd`, `tasks[]`, `chain[]`), `coms_peer_spawn`, and local-file `fetch_content`. Under `"deny"`, outside paths are blocked; under `"ask"`, outside access prompts and requires explicit per-call/session confirmation in interactive sessions. Installed skill roots (`~/.pi/agent/skills/`, `~/.agents/skills/`, installed package `skills/`, and validated symlinked skill dirs) and bundled `pi-orchestrator-config` package assets (`scripts/`, `templates/`, `agents/`, `rules/`, `prompts/`, `docs/` — never `~/.pi/` config/secret files like `auth.json`, `pi-config-settings.json`, or `discord.env`) remain usable fail-closed for read-only `read`/`ls`/`grep`/`find` and statically verified read/execute-only `bash` runs (`uv run`, `python3`, `node`/`tsx`, `bash`/`sh`, direct script/skill executables, and read-only readers), while `write`/`edit`, output redirections, mutating commands, write flags (`-o`/`--output`), and inline-code runners (`python3 -c`, `node -e`, `bash -c`, `perl -e`) stay strictly blocked. This is tool-layer + explicit-path enforcement, not OS-level containment — without kernel containment on host `bash`, opaque scripts can bypass command-text checks (including modifying `.pi/pi-config-settings.json` or calling reachable host daemons like Docker, Podman, or D-Bus). `coms_peer_spawn` launches a **native host process by default**; OS-level container isolation requires opting into `coms_peer_sandbox: "podman"`, and even Podman peers retain writable host-backed mounts (the workspace, shared `.pi/{memory,data}`, and peer coordination files). Sync and async subagents spawned by an interactive TUI parent bridge `"ask"` prompts to the parent UI over `pi-ws-server` with per-spawn tokens (`__PI_CONFIRM_BRIDGE_URL` / `__PI_CONFIRM_BRIDGE_TOKEN`; `subagent-confirm-bridge.ts`), stripping bridge env vars into child closure memory on init so LLM `bash` subprocesses never inherit them; headless parents, background workers (`fireAndForget`/cron/dream/`pr-retro`), nested children, and AFK parents fail closed on `"ask"`. Session grants clear on shutdown and `/forget-approvals`. |
| `outside_cwd_allowlist` | string list | `[]` | none (settings file only) | Real external paths/directories outside `cwd` explicitly allowed under `outside_cwd_access`. | Agent-edit protected. Global entries always apply; project entries apply only when `.pi/pi-config-settings.json` is untracked & non-symlinked. Editable in `/pi-config-settings`, PiDash Settings, or populated via `Always Allow Path` / `Always Allow Directory` in `ask` mode. |
| `outside_symlinks_cwd_allowlist` | string list | `[]` | none (settings file only) | Allowlisted symlinks inside `cwd` whose targets point outside `cwd`. | Agent-edit protected. Supports plain symlink path (`".pi/skills/pr-workflow"`) or target-pinned (`".pi/skills/pr-workflow -> /path/to/target"`). Auto-populated with target-pinned entries for existing escaping symlinks on interactive Pi start, `/new`, `/reload`, `/fork`, and when enabling `outside_cwd_access` (untracked project settings only; existing pins are never overwritten if a symlink is later repointed). Permits access **only** through the allowlisted symlink inside `cwd` (never direct external access unless also in `outside_cwd_allowlist`). Editable in `/pi-config-settings`, PiDash Settings, or populated via `Always Allow Symlink` in `ask` mode. |

### `tool_permissions`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `tool_permissions` | JSON object | `{}` | none (settings file only) | Declarative last-match-wins glob permission rules (`allow` / `ask` / `deny`) per tool, Pi 1.6 tool annotation selectors, and per-host `fetch_content` rules. | When empty (`{}`), preserves 100% existing behavior. When configured, runs strictly **after** built-in hard security blocks (`restricted_folders`, `bash-policy`, settings protection, `.approval-hmac-key` / `state.db` guards) so user rules can never weaken built-in invariants. Global rules are evaluated first, then untracked project rules (last matching rule wins; `"allow"` entries in git-tracked project settings are ignored). Supports tool name globs (`*`, `?`), Pi 1.6 tool annotation selectors (`annotation:destructive`, `annotation:openWorld`, `annotation:readOnly`, `annotation:idempotent`, or short aliases `destructive` / `openWorld`), and nested host rule maps for `fetch_content` (checking every URL in `url` and `urls[]` and failing closed on malformed or non-HTTP(S) URLs). Interactive `ask` prompts for host-scoped tools offer `Allow Once`, `Always Allow <hostname>` (scoped strictly to that exact normalized hostname, never `*`, HMAC-SHA256 authenticated in `.pi/data/state.db` `tool_host_approvals`, and cleared by `/forget-approvals`), and `Deny`. Agent tools and browser settings writes are blocked from modifying `tool_permissions`. Interactive-parent subagents bridge `ask` prompts to the parent UI; headless/non-UI/background/AFK sessions fail closed on any ungranted `ask` rule. |

```json
{
  "tool_permissions": {
    "fetch_content": {
      "*": "ask",
      "github.com": "allow",
      "*.redhat.com": "allow"
    },
    "mcp__*": "ask",
    "annotation:destructive": "ask"
  }
}
```

### `secret_obfuscation`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `secret_obfuscation` | boolean | `false` | `PI_SECRET_OBFUSCATION` | Enable reversible secret obfuscation for provider-bound LLM context and tool calls. | When `true`, collects secrets at session startup from secret-like env vars (`KEY\|SECRET\|TOKEN\|PASSWORD\|PASS\|AUTH\|CREDENTIAL\|PRIVATE\|OAUTH`, length >= 8), passwords embedded in `scheme://user:password@host` URLs, built-in credential patterns (Anthropic, OpenAI, GitHub, GitLab, AWS, Google, Slack, npm, Stripe, JWT, Bearer, PEM private keys), and optional `.pi/secrets.jsonc` / `~/.pi/agent/secrets.jsonc`. Replaces matches with deterministic `$$<LABEL>_<HASH>$$` placeholders in `tool_result` and `context` without mutating static system prompts (preserving prompt caches), and restores reversible placeholders in `tool_call` arguments right before execution. |

Optional `.pi/secrets.jsonc` or `~/.pi/agent/secrets.jsonc`:

```jsonc
{
  "entries": [
    // Reversible placeholder (min length 8)
    { "value": "my-internal-token-1234", "label": "INTERNAL", "mode": "obfuscate" },
    { "pattern": "MYAPP_[A-Z0-9]{16}", "label": "MYAPP", "mode": "obfuscate" },
    // One-way redaction (never restored in tool_call)
    { "value": "never-echo-back", "mode": "replace", "replacement": "[REDACTED]" }
  ]
}
```

```json
{
  "secret_obfuscation": true
}
```

```bash
export PI_SECRET_OBFUSCATION=true
```

See [Safety Enforcements](safety-enforcements.html) for details.

### `untrusted_tool_fencing`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `untrusted_tool_fencing` | boolean | `true` | `PI_UNTRUSTED_TOOL_FENCING` | Wrap external/untrusted tool outputs in delimiter-neutralized `<untrusted_tool_result>` data fences. | When `true`, wraps non-empty text blocks from `web_search`, `fetch_content`, `source_check`, `get_search_content`, built-in MCP resource tools (`list_mcp_resources`, `read_mcp_resource`, `list_mcp_resource_templates`), external `mcp__*` tools, and `codemode` calls that invoke them in `<untrusted_tool_result source="...">` fences after neutralizing case-insensitive `untrusted_tool_result` tokens. Runs before session spill without letting fence overhead trigger spurious spills; leaves workspace tools, local `codemode` runs, internal `pi-config` tools, tool errors, non-text blocks (images), and `structuredContent` untouched. Agent-edit protected (editable in `/pi-config-settings` and PiDash Settings), and unrecognized `PI_UNTRUSTED_TOOL_FENCING` values warn and fall back to `true`. |

```json
{
  "untrusted_tool_fencing": true
}
```

```bash
export PI_UNTRUSTED_TOOL_FENCING=false
```

See [Safety Enforcements](safety-enforcements.html#untrusted-tool-result-fencing) for details.

## Inter-Agent Communication Keys

### `coms_auto_start`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `coms_auto_start` | boolean | `true` | `PI_COMS_AUTO_START` | Automatically register interactive Pi sessions on COMS at startup so open sessions across repos can discover and message each other. | Interactive TUI sessions (`ctx.mode === "tui"` with UI) auto-register on `startup`, `/new`, `/resume`, and `/fork` using the sanitized basename of `cwd` (suffixing `-2`, `-3`, … only when a different live peer holds that name). Skips subagents (`PI_SUBAGENT_CHILD=1`), supervised RPC peers (`PI_COMS_SUPERVISED_PEER=1`), oneshot `pi -p`/`--mode json`, and explicit `pi --coms`. Calling `coms_stop` persists stopped state across `/reload`, `/resume`, and `/fork`. Setting `false` or `PI_COMS_AUTO_START=0` also takes effect on `/reload` for auto-registered sessions. |

```json
{
  "coms_auto_start": false
}
```

```bash
export PI_COMS_AUTO_START=0
```

### `coms_task_heartbeat_ms`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `coms_task_heartbeat_ms` | integer (min `10000`) | `300000` | `PI_COMS_TASK_HEARTBEAT_MS` | How often a joined coms session re-announces its task state. | Sets the timer interval for the periodic task-status broadcast to peers, so the shared task board stays fresh while the session is open. |

```json
{
  "coms_task_heartbeat_ms": 60000
}
```

```bash
export PI_COMS_TASK_HEARTBEAT_MS=60000
```

### `coms_probe_timeout_ms`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `coms_probe_timeout_ms` | integer `100`-`10000` | `1000` | `PI_COMS_PROBE_TIMEOUT_MS` | How long to wait when probing a peer's socket for liveness. | If the socket does not connect within this window it is reported stale and its registry entry becomes prunable. Only `ECONNREFUSED`/`ENOENT` count as stale, so transient errors are treated as live. |

```json
{
  "coms_probe_timeout_ms": 500
}
```

```bash
export PI_COMS_PROBE_TIMEOUT_MS=500
```

### `coms_timeout_ms`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `coms_timeout_ms` | integer | `1800000` | `PI_COMS_TIMEOUT_MS` | Coms session inactivity timeout before cleanup. | A session that has been idle this long is torn down and its socket and registry entry are released. 30 minutes. |

```json
{
  "coms_timeout_ms": 1800000
}
```

```bash
export PI_COMS_TIMEOUT_MS=1800000
```

### `coms_max_hops`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `coms_max_hops` | integer | `5` | `PI_COMS_MAX_HOPS` | Maximum message relay hops between peers. | Caps how many times a message may be relayed across the network, which bounds routing loops when peers cannot reach each other directly. |

```json
{
  "coms_max_hops": 5
}
```

```bash
export PI_COMS_MAX_HOPS=5
```

### `coms_entry_grace_period_ms`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `coms_entry_grace_period_ms` | integer | `30000` | `PI_COMS_ENTRY_GRACE_PERIOD_MS` | Grace period for new registry entries before a stale check applies. | A freshly announced peer is not probed for staleness during this window, so a slow start cannot get its entry pruned before it is reachable. 30 seconds. |

```json
{
  "coms_entry_grace_period_ms": 30000
}
```

```bash
export PI_COMS_ENTRY_GRACE_PERIOD_MS=30000
```

### `coms_dir`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `coms_dir` | string | `""` | `PI_COMS_DIR` | Override the default coms registry directory. | Relocates the peer registry and sockets from the default under `~/.pi/coms/`. Empty means auto-detect. |

```json
{
  "coms_dir": "/run/user/1000/coms"
}
```

```bash
export PI_COMS_DIR=/run/user/1000/coms
```

### `coms_peer_sandbox`, `coms_peer_sandbox_cpus`, `coms_peer_sandbox_memory`, `coms_peer_sandbox_pids_limit`, `coms_max_concurrent_peers`, `coms_peer_placement_preference`, `coms_peer_sandbox_base_image`

Global-only settings (`global_only: true` — project overrides are ignored) controlling opt-in rootless Podman container isolation, resource limits, concurrent supervised peer caps, and mechanical local/remote placement for `coms_peer_spawn` and `/coms` revive:

| Parameter | Type | Default | Environment variable | Description |
|---|---|---|---|---|
| `coms_peer_sandbox` | string (`"off"` \| `"podman"`) | `"off"` | `PI_COMS_PEER_SANDBOX` | Sole runtime sandbox authority for `coms_peer_spawn` and `/coms` revive (`"off"` = native host process, `"podman"` = isolated rootless Podman container). Not overridable by the LLM (`coms_peer_spawn` has no `sandbox` parameter); Podman unavailability fails closed with no native fallback. |
| `coms_peer_sandbox_cpus` | int (`1`–`128`) | `4` | `PI_COMS_PEER_SANDBOX_CPUS` | `--cpus` limit applied to each Podman peer container. |
| `coms_peer_sandbox_memory` | string (`128m`–`512g`) | `"4g"` | `PI_COMS_PEER_SANDBOX_MEMORY` | `--memory` limit applied to each Podman peer container (e.g. `"4g"`, `"8192m"`). Invalid values fall back safely to `"4g"`. |
| `coms_peer_sandbox_pids_limit` | int (`64`–`8192`) | `512` | `PI_COMS_PEER_SANDBOX_PIDS_LIMIT` | `--pids-limit` cap applied to each Podman peer container. |
| `coms_max_concurrent_peers` | int (`0`–`32`) | `5` | `PI_COMS_MAX_CONCURRENT_PEERS` | Maximum concurrently running supervised **local** COMS peers across projects (`0` = unlimited; interactive user TUI sessions are never counted, and enabled remote machines enforce their own `maxPeers` separately so total effective capacity is `localMax + sum(enabledRemote.maxPeers)`). |
| `coms_peer_placement_preference` | string (`"local"` \| `"remote"`) | `"local"` | `PI_COMS_PEER_PLACEMENT_PREFERENCE` | Default target pool for `coms_peer_spawn` when `machine` is omitted: `"local"` fills local up to `coms_max_concurrent_peers` and automatically spills over to the enabled remote machine with the most free slots; `"remote"` fills enabled remote machines first (most free slots, tie-broken by alias) and automatically spills over to local once remotes are full (falling back transparently to local when `remote_machines_enabled` is `false` or no remotes are enabled). Explicit `machine: "local"` or `machine: "<alias>"` pins placement without spillover. |
| `coms_peer_sandbox_base_image` | string | `"registry.fedoraproject.org/fedora:45"` | `PI_COMS_PEER_SANDBOX_BASE_IMAGE` | Pinned base image for `Containerfile.peer` builds (floating `:latest` is rejected). |

```json
{
  "coms_peer_sandbox": "podman",
  "coms_peer_sandbox_cpus": 4,
  "coms_peer_sandbox_memory": "4g",
  "coms_peer_sandbox_pids_limit": 512,
  "coms_max_concurrent_peers": 5,
  "coms_peer_placement_preference": "local",
  "coms_peer_sandbox_base_image": "registry.fedoraproject.org/fedora:45"
}
```

When `coms_peer_sandbox: "podman"` is enabled, static host global config and resources (`~/.pi/pi-config-settings.json(c)`, `~/.pi/web-search.json`, `~/.pi/skills/`, `~/.pi/agent/{rules,mcp.json,secrets.jsonc,skills,agents,prompts}`, static `~/.pi/agent/extensions/*.json(c)`; excluding TUI-only `themes/`) are mirrored read-only (`:ro`) into `/home/peer/.pi/`, static project-local `<repo>/.pi/` directories (`skills/`, `agents/`, `prompts/`, `rules/`, and other static subdirs) and top-level config files (`pi-config-settings.json(c)`, `settings.json`, `mcp.json`, `gortex.json`, `work-status.json`, `secrets.jsonc`, etc.) are synced into `<workspaceDir>/.pi/` (main repo root with worktree overlay), and host global (`~/.pi/memory` → `/home/peer/.pi/memory:rw`, `~/.pi/data` → `/home/peer/.pi/data:rw`) plus main-repository project memory and SQLite data (`<main-repo-root>/.pi/memory` → `<workspaceDir>/.pi/memory:rw`, `<main-repo-root>/.pi/data` → `<workspaceDir>/.pi/data:rw`, skipped if tracked in Git) are bind-mounted directly read-write so Podman peers share live memory/embeddings/scores and inherit the same global and project settings as native sessions. Dynamic, runtime, log, cache, backup, and secret paths (`logs/`, `run/`, `tmp/`, `cache/`, `sessions/`, `tasks/`, `coms/`, `coms-net/`, `sandboxes/`, `statuspage/`, `pidiff-ports/`, `blobs/`, `cron/`, `git/`, `npm/`, `lsp/`, `pi-config/`, `.env`, `*.env`, `discord-state.json`, `*.log`, `*.lock`, `*.db`, `*.sqlite*`, `*.bak.*`, `pi-config-last-version`, `.approval-hmac-key`) are strictly excluded (and `memory/` + `data/` stay excluded from `:ro` static snapshots and `syncProjectPiResources` file copying). See [Inter-Agent Communication](inter-agent-communication.html) for details.

## Sidecar Server Logging

### `sidecar_log_level`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `sidecar_log_level` | string | `info` | `PI_SIDECAR_LOG_LEVEL` | Log level for the pi-sidecar server. | The resolved value is written into the process environment on session start, where both the Node sidecar and the Python client read it. An empty value clears the variable and lets the sidecar fall back to its own default. |

```json
{
  "sidecar_log_level": "debug"
}
```

```bash
export PI_SIDECAR_LOG_LEVEL=debug
```

See [Pi-Sidecar](pi-sidecar.html) for details.

## Module File Logging

Each key below is a **level string**, not a boolean. Accepted values are `off`, `debug`, `info`, `warn`, and `error`; anything else is ignored and the next resolution layer is used. `off` disables the module's file log entirely.

A module resolves its level in this order: the `log_<module>` setting → the `PI_LOG_<MODULE>` environment variable → `info`. Lines below that level are dropped before the file is touched, and the resolved level is cached for 30 seconds.

At `debug`, state that is re-read on a timer or on every render (widget updates, resolved settings, log levels) is logged only when it changes, and streamed tokens are not logged one by one. The provider stream log below is the exception.

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `log_pitasks` | string | `info` | `PI_LOG_PITASKS` | Log level for the pitasks module. | Controls the verbosity of `~/.pi/logs/pitasks/<session-id>/main.log` — task list operations and reminder fires. |
| `log_orchestrator` | string | `info` | `PI_LOG_ORCHESTRATOR` | Log level for the orchestrator module. | Controls the verbosity of `~/.pi/logs/orchestrator/<session-id>/main.log` — delegation, settings resolution, and enforcement decisions. |
| `log_async_agents` | string | `info` | `PI_LOG_ASYNC_AGENTS` | Log level for the async-agents module. | Controls the verbosity of `~/.pi/logs/async_agents/<parent-session-id>/<job-id>.log` — spawn, poll, and delivery events for background agents. |
| `log_rules` | string | `info` | `PI_LOG_RULES` | Log level for the rules module. | Controls the verbosity of `~/.pi/logs/rules/<session-id>/main.log` — rule loading, placeholder substitution, and rule-matched events. |
| `log_memory` | string | `info` | `PI_LOG_MEMORY` | Log level for the memory module. | Controls the verbosity of `~/.pi/logs/memory/<session-id>/main.log` — memory capture, scoring, and promotion decisions. |
| `log_settings_tui` | string | `info` | `PI_LOG_SETTINGS_TUI` | Log level for the settings-tui module. | Controls the verbosity of `~/.pi/logs/settings_tui/<session-id>/main.log` — `/pi-config-settings` reads and writes. |
| `log_cron` | string | `info` | `PI_LOG_CRON` | Log level for the cron module. | Controls the verbosity of `~/.pi/logs/cron/<session-id>/main.log` — scheduled job registration and fires. |
| `log_oneshot` | string | `info` | `PI_LOG_ONESHOT` | Log level for the oneshot argv helpers. | Controls the verbosity of `~/.pi/logs/oneshot/<session-id>/main.log` — one-shot runs of `pi -p` and `--mode json`. |

> **Note:** Async agent logs nest under the parent pi session directory, not the subagent's own session id, so a whole job tree stays in one place. Subagent and child-process logs use the same `<name>/<parent-session-id>/<file>` layout.

```json
{
  "log_orchestrator": "debug",
  "log_async_agents": "debug"
}
```

```bash
export PI_LOG_ORCHESTRATOR=debug
```

> **Tip:** The Settings TUI renders each of these as a select list from the schema enum, so the valid values never have to be remembered.

## Task Lifecycle Keys

### `task_auto_clear_enabled`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `task_auto_clear_enabled` | boolean | `true` | `PI_TASK_AUTO_CLEAR_ENABLED` | Enables time-based removal of completed tasks. | When on, a one-minute sweep deletes completed tasks older than `task_auto_clear_minutes` and refreshes the task widget. Set to `false` to keep the history. |

```json
{
  "task_auto_clear_enabled": false
}
```

```bash
export PI_TASK_AUTO_CLEAR_ENABLED=false
```

### `task_auto_clear_minutes`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `task_auto_clear_minutes` | integer `1`-`1440` | `10` | `PI_TASK_AUTO_CLEAR_MINUTES` | How long a completed task is kept before removal. | Measured from the task's `completed_at` timestamp, not from session start. Only used while `task_auto_clear_enabled` is on. |

> **Warning:** Only integer values in the range `1`-`1440` are accepted. Invalid values fall back to the next resolution layer or the default.

```json
{
  "task_auto_clear_minutes": 60
}
```

### `task_reminder_enabled`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `task_reminder_enabled` | boolean | `true` | `PI_TASK_REMINDER_ENABLED` | Enables the periodic nudge when tasks are pending but none is in progress. | When on, a `task-focus-reminder` message is injected to restart the turn. Requires at least one active task, no `in_progress` task, and an idle agent. Set to `false` to silence it. |

```json
{
  "task_reminder_enabled": false
}
```

```bash
export PI_TASK_REMINDER_ENABLED=false
```

### `task_reminder_interval_minutes`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `task_reminder_interval_minutes` | integer `1`-`60` | `10` | `PI_TASK_REMINDER_INTERVAL_MINUTES` | Minimum gap between two pending-task reminders. | The sweep itself runs every minute; this key is the throttle that decides when a reminder is actually delivered. Only used while `task_reminder_enabled` is on. |

> **Warning:** Only integer values in the range `1`-`60` are accepted. Invalid values fall back to the next resolution layer or the default.

```json
{
  "task_reminder_interval_minutes": 30
}
```

### `task_stale_in_progress_enabled`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `task_stale_in_progress_enabled` | boolean | `true` | `PI_TASK_STALE_IN_PROGRESS_ENABLED` | Enables reminders for tasks stuck `in_progress` for too long. | When on, a stale reminder fires when an agent-assigned task without a running or queued async agent has been `in_progress` longer than `task_stale_in_progress_minutes`. Set to `false` to disable the stale check. |

```json
{
  "task_stale_in_progress_enabled": false
}
```

```bash
export PI_TASK_STALE_IN_PROGRESS_ENABLED=false
```

### `task_stale_in_progress_minutes`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `task_stale_in_progress_minutes` | integer `5`-`1440` | `30` | `PI_TASK_STALE_IN_PROGRESS_MINUTES` | How long a task may stay `in_progress` before it counts as stale. | Acts as both the staleness threshold and the cooldown between stale reminders. Only used while `task_stale_in_progress_enabled` is on. |

> **Warning:** Only integer values in the range `5`-`1440` are accepted. Invalid values fall back to the next resolution layer or the default.

```json
{
  "task_stale_in_progress_minutes": 60
}
```

### `task_headless_idle_reminder_minutes`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `task_headless_idle_reminder_minutes` | integer `1`-`30` | `2` | `PI_TASK_HEADLESS_IDLE_REMINDER_MINUTES` | Base idle delay before a headless supervised COMS peer is nudged about open unblocked tasks. | Active only when `PI_COMS_SUPERVISED_PEER=1` and either `task_reminder_enabled` or `task_stale_in_progress_enabled` is on. Replaces the unbounded 10m/30m timers on supervised peers (falling back only on unexpected error) so an externally blocked peer stops burning tokens after the cap. Fires only after a run settles (`!agentBusy && !inAgentRun`), with `0` running/queued async agents for the current session, and at least one unblocked non-user `in_progress` or `pending` task, delivered with `deliverAs: "followUp"`. Uses bounded backoff (`1x`, `2.5x`, `5x`, max 3 consecutive nudges) and resets on any real non-reminder turn or open-task structural state change (ignoring token telemetry writes and completed-task GC). Interactive TUI sessions keep their 10m/30m thresholds unchanged. |

> **Warning:** Only integer values in the range `1`-`30` are accepted. Invalid values fall back to the next resolution layer or the default.

```json
{
  "task_headless_idle_reminder_minutes": 5
}
```

```bash
export PI_TASK_HEADLESS_IDLE_REMINDER_MINUTES=5
```

### Task storage environment variables

Task store location is selected once at extension registration through environment variables rather than `pi-config-settings.json`,
and advertised to `coms` peers via `task_store_path`.

| Environment variable | Values | Default | Effect |
|---|---|---|---|
| `PI_TASK_SCOPE` | `session` or `project` | `session` | `session` stores tasks in `.pi/tasks/tasks-<sessionId>.json`; `project` shares `.pi/tasks/tasks.json` under the project directory. |
| `PI_TASKS` | file path, list id, or `off` | unset | Overrides `PI_TASK_SCOPE`. Absolute and `./`-relative paths resolve to that file, a bare id uses `~/.pi/tasks/<id>.json`, and `off` keeps tasks in memory only. |

```bash
export PI_TASK_SCOPE=project
export PI_TASKS=./.pi/tasks/custom-board.json
```

See [Managing Custom Agents](managing-custom-agents.html) for details.

## Reload handshake

The reload handshake lives entirely in `.pi/run/`. The interactive session watches
`.pi/run/reload.flag`. While a turn or compaction is active (`ctx.isIdle() === false`), the watcher defers
dispatch without parking `reload.pending` or blocking follow-up turns, and triggers once idle
(`agent_settled`, `agent_end`, `turn_end`, or the next watcher tick). When dispatched, `/reload-flag`
claims one pathname by rename into `.pi/run` before reading its nonce, parks an owner- and
`startToken`-stamped `reload.pending`, performs a bounded idle wait (`15s`), and reloads through the
public command API. The replacement runtime publishes that pending nonce to `reload.done`.
A newer flag remains for another reload.

Manual `/reload` has no trustworthy public pre-load nonce boundary. Without pending
state it leaves any sitting flag untouched for a conservative extra reload. It does
not publish an unproven confirmation. Fresh-start inspection removes only corrupt
`reload.pending` records (empty or missing a valid `pid:session` owner), preserving
both unconfirmed requests and `reload.done` completion markers regardless of age so a
requester polling after a long turn never loses completion proof. Reload failures — including thrown
errors, `false` returns, `waitForIdle()` timeouts, silent non-shutdown returns from `ctx.reload()`,
and unacknowledged dispatches (`10s`) — always release the owner's dispatch latch and re-enable the
watcher with exponential backoff (`1s` doubling up to `30s`, reset immediately when a new flag nonce
appears). Non-reload shutdown atomically
releases the departing owner's pending into a claim whose filename records that
owner's release intent. It never overwrites a newer pending publication. Live foreign
pending owners are never taken over based on age.

Publication contract: every writer must finish a unique temporary file in the target
directory, close it, then atomically rename it to `reload.flag`. Never truncate the
published file or keep writing through an open descriptor after publication. Consumers
cannot freeze such descriptors, so shell redirection and in-place writes are unsupported.
The flag is a latest-publication slot, not a lossless queue for simultaneous publishers.
A requester must poll for its exact nonce, never treat any completion marker as success.

Unreadable claims, failed pending publication, and restoration collisions retain their
`.claim` files in `.pi/run`. Watchers scan retained `.pi/run` claims in filename order,
retrying retained claims before newly claimed flags. Recovery parks an owned pending and performs
another reload before confirmation. Exclusive pending publication prevents replacement of
an existing current pending; a failed attempt retains the claim. A crash after pending
publication but before claim removal can cause an extra reload, never an unproven completion.
Empty or syntactically invalid `reload.pending` files are safely removed as corrupt
(`reload_pending_corrupt`) so deploys never wedge, whereas transiently unreadable files
(such as `EACCES`) remain untouched and retry with backoff. Live foreign pending claims stay
with their owner unless that owner explicitly released them, its process has exited, or a
mismatched OS `startToken` proves PID reuse (`reload_pending_pid_reused`).
Keep `.pi/run` intact across retries; deleting runtime files discards recoverable requests.
Oneshot and headless RPC sessions never touch handshake state, and linked git worktrees do not auto-reload.

## Log Cleanup Keys

`~/.pi/logs` is cleaned once a day, by whichever comes first: a session start or the hourly check in
`pi-ws-server`. The cleanup trims oversized files, deletes files past the retention age, then deletes the oldest
files until the total fits. All three settings are global only (`~/.pi/pi-config-settings.json` or an environment
variable). Files written in the last 24 hours are never deleted for size, because they may belong to a live
session. Symlinks are never followed.

> **Upgrade note:** the first cleanup after an upgrade can delete many gigabytes of old logs. Copy anything you
> want to keep out of `~/.pi/logs`, or set the keys below to `0` first.

### `logs_retention_days`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `logs_retention_days` | integer `0`-`3650` (`global_only: true`) | `14` | `PI_LOGS_RETENTION_DAYS` | Age limit for log files. | Deletes files not written for this many days. `0` disables. An invalid value deletes nothing. |

### `logs_max_size`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `logs_max_size` | string (`global_only: true`) | `"2G"` | `PI_LOGS_MAX_SIZE` | Size limit for the whole directory. Same forms as `project_tmp_max_size`. | Deletes the oldest files until the total fits. `"0"` disables. An invalid value deletes nothing. |

### `log_max_file_size`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `log_max_file_size` | string (`global_only: true`) | `"50M"` | `PI_LOG_MAX_FILE_SIZE` | Size limit for one log file. Same forms as `project_tmp_max_size`. | A full file moves to `<file>.1`, replacing the previous copy. Daemon and script logs are trimmed by the daily cleanup instead. `"0"` or an invalid value disables. |

## Project Temp Cleanup Keys

`.pi/tmp` is swept at session start when it grows past the size cap. Size is the only trigger and age is the
safety floor, so a project under the cap is never touched however old its entries are. Nothing in `.pi/tmp` is
exempt: daemon control files (`pidiff.pid`, `pidiff.port`, `reload.flag`, `reload.done`, `reload.pending`) and
the sweep lock live in `.pi/run`, outside the swept directory. A symlink is unlinked without following it, a
sweep whose `.pi/tmp` resolves outside the checkout is refused, and the sweep is skipped in one-shot sessions
(`pi -p`, `--mode json`, piped print sessions).

### `project_tmp_max_size`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `project_tmp_max_size` | string | `"2G"` | `PI_PROJECT_TMP_MAX_SIZE` | Size cap for `.pi/tmp`. Accepted forms: `2G`, `2GB`, `2GiB`, `2048M`, `100M`, `1.5G`, or a bare number in MB (`2048` = 2G). `"0"` disables the sweep. | Above the cap, the sweep deletes top-level entries oldest-first until the directory fits again. |

> **Warning:** An unparsable value (`2Q`, `2gig`, empty) logs a warning and deletes nothing on that run — a bad
> value may only ever clean less, never more.

```json
{
  "project_tmp_max_size": "4G"
}
```

```bash
export PI_PROJECT_TMP_MAX_SIZE=4G
```

### `project_tmp_retention_days`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `project_tmp_retention_days` | integer `1`-`365` | `7` | `PI_PROJECT_TMP_RETENTION_DAYS` | Safety floor: size pressure may only delete entries older than this many days. | Never a trigger — an over-cap directory whose entries are all younger deletes nothing. A directory is aged by its newest nested file, so an actively used task dir is not swept for being created long ago. |

```json
{
  "project_tmp_retention_days": 14
}
```

## Session Spill, Blob Externalization, and Pre-Compaction Elision Keys

Long-running sessions keep session `.jsonl` files lean by spilling oversized text `tool_result` outputs to `<sessionFile-without-.jsonl>/local/<N>.log` (falling back to `.pi/tmp/session-local/<sessionId>/` when running with `--no-session`), externalizing oversized or repeated image blocks into the content-addressed store `~/.pi/blobs/<sha256>` (plus a typed `.ext` sidecar when the MIME type is known), and mechanically eliding older bulky `toolResult` text blocks before full LLM compaction when context usage crosses a high-water threshold.

Elision never rewrites user messages, assistant prose, thinking/reasoning blocks, images, small tool results, or turns inside the protected recent window; every elided block links to a recoverable spill file (reusing an existing spill file when already spilled) and preserves tool-call / tool-result pairing. Ordinary turns below the high-water threshold are never mutated so provider prompt caches stay intact.

### `session_spill_enabled`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `session_spill_enabled` | boolean | `true` | `PI_SESSION_SPILL_ENABLED` | Enable spilling oversized text tool results to disk. | When `true`, text `tool_result` blocks exceeding `session_spill_threshold_chars` are written atomically to `<session-dir>/local/<N>.log` and replaced inline with a bounded head/tail preview + spill path. |

### `session_spill_threshold_chars`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `session_spill_threshold_chars` | integer `1000`-`5000000` | `50000` | `PI_SESSION_SPILL_THRESHOLD_CHARS` | Character threshold for spilling text tool results. | Text blocks at or below this length remain inline untouched; longer blocks are spilled and previewed. |

### `session_blob_externalize`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `session_blob_externalize` | boolean | `true` | `PI_SESSION_BLOB_EXTERNALIZE` | Enable content-addressed image externalization for tool results. | Oversized (>512 KiB decoded) or repeated image blocks in a session are deduplicated into `~/.pi/blobs/<sha256>` (with a typed `.ext` sidecar when MIME type is known) and replaced with a hash/path pointer; first-time normal-sized images remain inline so the model can view them. |

### `session_kept_images`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `session_kept_images` | integer `0`-`32` | `4` | `PI_SESSION_KEPT_IMAGES` | Post-batch target count of most recent `toolResult` image blocks kept in provider-bound context. | Prunes older `toolResult` image blocks in discrete batches in the `context` hook for prompt-cache stability: once live images reach `N + batchSlack` (where `batchSlack = min(4, max(2, N))`), the oldest excess images are replaced with `"An earlier image was removed from context. Take a new screenshot or read the file again if you need it."` back down to `N` (so up to `N + batchSlack - 1` live images may appear transiently between batch steps — e.g. up to 7 at default `4`, or 35 at `32`), and prior placeholders replay bit-for-bit until `session_kept_images` changes or the session resets. Never mutates the on-disk session JSONL or touches user-attached images. Setting `0` disables image pruning and keeps all images. |

### `pre_compaction_elision`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `pre_compaction_elision` | boolean | `true` | `PI_PRE_COMPACTION_ELISION` | Enable deterministic zero-LLM-cost elision of old bulky tool results before compaction. | Commits `context_edit` drafts at `turn_end` (before Pi's automatic compaction threshold checks) and guards `context` once usage crosses `pre_compaction_elision_threshold_pct`, reclaiming headroom without an LLM compaction call. |

### `pre_compaction_elision_threshold_pct`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `pre_compaction_elision_threshold_pct` | integer `30`-`95` | `70` | `PI_PRE_COMPACTION_ELISION_THRESHOLD_PCT` | High-water context usage percentage that triggers elision. | Below this threshold (with no prior elisions), the `context` hook returns without modifying messages. At or above it, trimming waits until one pass can free at least 10% of the context, then trims everything eligible at once, because each pass re-sends the conversation at the uncached price. From 90% usage the 10% rule no longer applies. Keep this value no higher than `auto_compact_threshold_pct` when that is set, or LLM compaction usually runs first; Pi warns at startup otherwise. |

### `pre_compaction_elision_keep_turns`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `pre_compaction_elision_keep_turns` | integer `1`-`50` | `6` | `PI_PRE_COMPACTION_ELISION_KEEP_TURNS` | Number of most recent user turns kept completely intact. | Every assistant/tool exchange inside the last N user turns is never elided below 90% usage; once usage reaches both `pre_compaction_elision_threshold_pct` and `90%` emergency high-water pressure, the protected window tightens to the latest 1 user turn (and at most the last 2 assistant steps inside a single long multi-step turn) to reclaim headroom from older tool outputs during long runs. |

### `pre_compaction_elision_min_chars`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `pre_compaction_elision_min_chars` | integer `200`-`500000` | `2000` | `PI_PRE_COMPACTION_ELISION_MIN_CHARS` | Minimum character length for an older `toolResult` text block to be elided. | Smaller older tool results stay inline untouched. |

### `auto_compact_threshold_pct`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `auto_compact_threshold_pct` | integer `0` or `20`-`99` | `0` | `PI_AUTO_COMPACT_THRESHOLD_PCT` | Opt-in context window usage percentage that triggers LLM auto-compaction on `agent_settled`. | `0` disables percentage-based auto-compaction and leaves Pi's default token reserve (`compaction.reserveTokens`) in charge. Values `20`-`99` trigger `ctx.compact()` on `agent_settled` (Pi's final settled boundary after mechanical `pre_compaction_elision` runs on `turn_end` and any retries or queued follow-ups finish) whenever context usage reaches `>= N%`, skipping aborted runs, oneshot runs (`pi -p` / `--mode json`), and subagent children (`PI_SUBAGENT_CHILD=1`), deferring and logging `auto_compact_deferred_pending_messages` while pending follow-up/steering messages exist until they drain, and suppressing immediate repeat attempts until usage drops below the threshold, grows by at least 10 percentage points above the post-compaction floor, or the session resets. Separately, a fail-soft compaction input-budget guard (`compaction-guard.ts`) runs on `session_before_compact` across all triggers (`manual`, `threshold`, `overflow`) to keep summarization payloads within a safe input budget (`<= 65%` of `contextWindow`) so output/thinking tokens are never starved. Values `1`-`19`, `<0`, `>99`, and non-integers are rejected. |

### `auto_afk_minutes`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `auto_afk_minutes` | integer `0`-`1440` (`global_only: true`) | `0` | `PI_AUTO_AFK_MINUTES` | Opt-in global-only inactivity timeout (in minutes) on an open interactive prompt (`ask_user`, bridged approval/selection dialogs, or `settings_set`) before safely discarding/denying the prompt and activating global AFK presence. | `global_only: true` (project-scope overrides are ignored). `0` disables the Auto-AFK timer. Values `1`-`1440` start a single timer when an interactive prompt opens (showing `auto-AFK in Xm` in the prompt footer), reset the countdown on any TUI keypress, and cancel it on a valid answer. On timeout, the prompt is strictly discarded/denied (never auto-approved), PiDash and Discord cards are dismissed via `pidash:ui-dismiss`, and presence-only global AFK activates via `~/.pi/afk.json` (`0o600`, `PI_AFK_FILE` override for tests; watched across sessions with `stat` freshness checks). Bare `/afk` sets global presence (safe default: `ask_user` defers immediately, approvals fail closed, presence-only — does not change project rules or permissions); `/afk <extra msg>` sets global presence while keeping `<extra msg>` strictly scoped to the originating session (never written to `~/.pi/afk.json` or broadcast to other sessions); `/afk --local [msg]` activates session-local AFK (`afkScope: "local"`, shown as `AFK (local)` in the TUI footer and PiDash) without modifying `~/.pi/afk.json`. Any real human message in any interactive session (never synthetic COMS/cron/async inputs or supervised headless peers) immediately clears `~/.pi/afk.json`, clearing global AFK and any session-only `/afk` instructions while leaving `--local` sessions active until messaged directly. PiDash `InfoBar`, `SessionSidebar`, `/api/sessions` (`afkScope`), and `/api/status` (`globalAfk`, `sessions.afkGlobal`, `sessions.afkLocal`) reflect global vs. local AFK live. |

### `discord_ask_delay_minutes`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `discord_ask_delay_minutes` | integer `0`-`60` | `1` | `PI_DISCORD_ASK_DELAY_MINUTES` | Delay in minutes before forwarding interactive prompts (`ask_user` or bridged approvals/selections) to Discord. | Resolved live per session `cwd` (`project > env > global > default`) when each interactive prompt arrives. `0` forwards immediately. Values `1`-`60` arm an `.unref()`'d timer; answering in the TUI/PiDash (`ui-dismiss` / `ui_prompt_end`), receiving a replacement prompt for that session, disconnecting the session, or shutting down cancels the timer so zero Discord messages or `#ask-user` pings are sent. Surfaced as `askDelayMinutes` on `/api/discord` and in PiDash's collapsible Discord status section. |

```json
{
  "session_spill_enabled": true,
  "session_spill_threshold_chars": 50000,
  "session_blob_externalize": true,
  "session_kept_images": 4,
  "pre_compaction_elision": true,
  "pre_compaction_elision_threshold_pct": 70,
  "pre_compaction_elision_keep_turns": 6,
  "pre_compaction_elision_min_chars": 2000,
  "auto_compact_threshold_pct": 0,
  "auto_afk_minutes": 0,
  "discord_ask_delay_minutes": 1
}
```

## Per-Turn Thinking Magic Keywords

### `magic_keywords`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `magic_keywords` | boolean | `true` | `PI_MAGIC_KEYWORDS` | Enables per-turn magic keywords (`ultrathink` / `chillax`) in user prose. | When `true`, standalone lowercase `ultrathink` temporarily raises thinking effort to the current model's highest supported level for that turn (with a hidden careful-reasoning notice) and `chillax` lowers thinking effort to the model's lowest active reasoning level (such as `minimal` or `low`, never turning reasoning completely off and never enabling thinking when off). The override stays active across multi-tool turns within the same prompt, and the previous thinking level is restored on `agent_end` (or terminal `turn_end` error/abort) without overwriting persisted thinking preferences. Fenced code blocks, inline code spans, HTML/XML tags/comments, URLs, paths, identifiers (`ultrathink.ts`, `foo::chillax`, `ultrathink()`), and synthetic prompts are ignored, with zero prompt-cache impact when no keyword matches. |

```json
{
  "magic_keywords": true
}
```

```bash
export PI_MAGIC_KEYWORDS=false
```

## Per-Turn File Snapshots

### `turn_snapshots`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `turn_snapshots` | boolean | `true` | `PI_TURN_SNAPSHOTS` | Enables lightweight git shadow-tree snapshots before mutating turns for `/undo` and `/redo`. | When `true`, asynchronously captures a shadow git tree using a temporary `GIT_INDEX_FILE` before the first `write`, `edit`, or `bash` call in a turn inside a git repo (default 30s timeout, override via `PI_TURN_SNAPSHOTS_TIMEOUT_MS`) and records the turn on `agent_end` only if files changed (bounded per-session stack of 20 turns). `/undo` and `/redo` restore only the paths affected by that turn, abort on conflicting post-turn edits or ignored-file collisions, and never touch `.git/index`, `HEAD`, branches, reflog, `git stash`, or gitignored files. Safely no-ops outside git repos and in subagent children (`PI_SUBAGENT_CHILD=1`). |

```json
{
  "turn_snapshots": true
}
```

```bash
export PI_TURN_SNAPSHOTS=false
```

## Human Q&A Reader Overlay

### `qa_overlay_shortcut`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `qa_overlay_shortcut` | string | `"alt+q"` | `PI_QA_OVERLAY_SHORTCUT` | Keyboard shortcut to open the `/qa` human Q&A reader overlay. | Registers a Pi keyboard shortcut that opens the scrollable `/qa` overlay built on `SessionManager.getTree()` (listing human Q&A pairs newest-first with Pi `/tree` labels, `b` active/all-branches toggle, `/` live filter, `Enter` full reader, `r` whole-answer quoting, and `1`–`9` section/item quoting via `ctx.ui.pasteToEditor()`; running `/qa` as a command also enables `g` tree navigation via `ctx.navigateTree()`). Set to `""` to disable the shortcut while keeping the `/qa` slash command active; invalid key syntax logs a warning and falls back to `/qa` in the 1-line buried-answer hint widget. Skipped in subagent children (`PI_SUBAGENT_CHILD=1`). |

```json
{
  "qa_overlay_shortcut": "alt+q"
}
```

```bash
export PI_QA_OVERLAY_SHORTCUT=""
```

## Desktop Notifications

### `desktop_notifications`

| Parameter | Type | Default | Environment variable | Description | Effect |
|---|---|---|---|---|---|
| `desktop_notifications` | boolean | `true` | `PI_DESKTOP_NOTIFICATIONS` | Enables Linux desktop notifications via `notify-send` when action is required, a task completes, or an async agent finishes. | Set globally in `~/.pi/pi-config-settings.json` to configure the default across all projects, override per repository in `.pi/pi-config-settings.json` (both muting a noisy repo when globally on and enabling a specific repo when globally off; linked worktrees inherit the main checkout's project setting), or override for a shell/session with `PI_DESKTOP_NOTIFICATIONS=0\|1`. Follows standard `Project > Env > Global > Default` resolution. Subagent children (`PI_SUBAGENT_CHILD=1`) never emit desktop notifications. Changes saved via `/pi-config-settings`, `settings_set`, or PiDash Settings take effect immediately. |

```json
{
  "desktop_notifications": false
}
```

```bash
export PI_DESKTOP_NOTIFICATIONS=0
```

## Environment-only Process Flag

### `PI_SUBAGENT_CHILD`

| Parameter | Type | Default | Description | Effect |
|---|---|---|---|---|
| `PI_SUBAGENT_CHILD` | string | unset | Process flag set to `"1"` for subagent child processes. | Disables parent-session-only startup behavior such as pidash/pidiff registration and settings cache reset hooks in child processes. |

```bash
PI_SUBAGENT_CHILD=1
```

See [Running Background Agents and Scheduled Tasks](async-agents-and-cron.html) for details.

### `PI_CODING_AGENT_DIR` / `--agent-dir`

| Parameter | Type | Default | Description | Effect |
|---|---|---|---|---|
| `PI_CODING_AGENT_DIR` / `--agent-dir` | string | `~/.pi/agent` | Custom Pi agent configuration directory (Pi 1.7.0 `--agent-dir <dir>` or `--agent-dir=<dir>` CLI flag, or `PI_CODING_AGENT_DIR` env var). | Extensions resolve agent files in order: explicit parameter → CLI `--agent-dir` → `PI_CODING_AGENT_DIR` → `~/.pi/agent`. When launched with `--agent-dir`, spawned subagents and supervised COMS peers inherit it via `PI_CODING_AGENT_DIR`. |

```bash
pi --agent-dir /path/to/custom-agent
```

### `RTK_TELEMETRY_DISABLED` & `rtk proxy <command>`

When optional `rtk` output compaction is installed (via `uv run scripts/install.py` or inside `Containerfile.peer`), `pi-config` enforces `RTK_TELEMETRY_DISABLED=1` in the host `rtk` launcher, `Containerfile.peer`, and `scripts/podman-peer-entrypoint.sh`.

- **Raw output escape hatch:** Prefix a command with `rtk proxy <command>` (or its newer alias `rtk bypass <command>`) whenever exact unfiltered stdout is needed (for example, strict machine-readable output such as `rtk proxy git status --porcelain`).
- **Transparent safety enforcement:** `extensions/orchestrator/bash-policy.ts` unwraps `rtk proxy <command>` and `rtk bypass <command>` transparently just like `rtk <command>` — read-only commands still receive a read-only pass, and dangerous, git-guard, or protected-target commands cannot bypass enforcement behind `rtk proxy`.

### `PI_PEER_REAP_GRACE_MS`

| Parameter | Type | Default | Description | Effect |
|---|---|---|---|---|
| `PI_PEER_REAP_GRACE_MS` | int (`50`–`15000`) | `3000` | Process-group reaping grace window (ms) in `scripts/podman-peer-entrypoint.sh`. | Controls how long the Podman peer entrypoint waits after forwarding `SIGTERM`/`SIGINT` (or after `pi` exits with surviving process-group children) before escalating to `SIGKILL` for detached child/grandchild processes. |

## Temporary Pi 1.7.0 Upstream Workarounds

Two narrow, non-configurable runtime guards in `extensions/shared/pi-upstream-workarounds.ts` (mirrored for non-overflow classification in `packages/pi-sidecar/src/pi-upstream-workarounds.ts`) work around Pi `1.7.0` upstream edge cases (issue `#1578`):

- **Non-overflow HTTP / quota / TPM-RPM compaction guard:** Suppresses false context-overflow classification when a provider error is clearly an HTTP `401/402/403/404/408/409/410/429/5xx` API/transport error, quota limit (`insufficient_quota`, `quota_exceeded`, `usage_limit_reached`), or rate-limit / `TPM`/`RPM`/`TPD`/`RPD` error. In the orchestrator, `session_before_compact` cancels spurious `reason: "overflow"` compactions triggered by those errors while preserving real context-overflow, manual, and threshold compactions. In `pi-sidecar`, error classification avoids treating those errors as overflow / HTTP `413`.
- **Codemode unfinished-call warning notice:** When a `codemode` tool result ends with `(cancelled)` or `(running)` nested tool calls, the orchestrator appends a non-duplicating warning notice reminding the model that nested side effects may have unknown outcomes and to verify external state before repeating non-idempotent actions.

**Revert trigger:** Both workarounds carry `TODO(pi-upstream)` comments referencing `#1578` and are intended to be deleted once `MIN_PI_VERSION` advances past upstream fixes in `@earendil-works/pi-ai` (`NON_OVERFLOW_PATTERNS`) and `@earendil-works/pi-coding-agent` (settling pending codemode calls).

## Related Pages

- [Installation & Quickstart](quickstart.html)
- [Daemon & Websocket Networking](daemon-and-websockets.html)
- [Curating Project Memory](curating-project-memory.html)
- [Running Background Agents and Scheduled Tasks](async-agents-and-cron.html)
