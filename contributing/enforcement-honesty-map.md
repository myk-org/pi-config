# Enforcement Honesty Map

Declares what is actually code-enforced versus prompt-only. A tier is about
**checkability**, not importance — prose rules can still be load-bearing.

| Tier | Meaning | Mechanism |
| --- | --- | --- |
| `code` | Runtime hooks act without relying on LLM compliance | `enforcement-rules.ts`, bash enforcement policy in `bash-policy.ts` |
| `injected` | Present in situation report / rules markdown; LLM compliance only | Topic memories, package/user/project `rules/*.md` |
| `aspirational` | Documented guidance with no injection or hook guarantee | Rare edge docs, stale comments |

## Code tier (mechanical)

- Memory entries with `trigger` + `action` (and optional `verifier`) in `.pi/data/state.db` (`kv_state` key `memory-scoring`; legacy `.pi/memory/memory-scores.jsonl` auto-migrated)
- Topic marker `*(enforced)*` (display only; scores hold the binding)
- Trigger types: `bash_contains`, `bash_regex`, `tool_name`, `file_modified`
- Actions: `block`, `warn`, `run_after <cmd>`
- Verifiers: `tool_called <tool> before <command>` at `turn_end`
- Specialist agent routing delegation gate (`checkSpecialistDelegationBlock` in `bash-policy.ts`, wired through
  `evaluateBashPolicy` / `enforcement.ts`): governed by `enforce_agent_routing` (`"overrides"` default, `"all"`, or
  `"off"`, env `PI_ENFORCE_AGENT_ROUTING`). For top-level orchestrator `bash` calls only (skipped when
  `PI_SUBAGENT_CHILD === "1"` and respecting `enforcement_allowed_commands`), performs shell-token-aware matching across
  compound commands, wrappers, and env prefixes (never false-positiving on quoted strings, comments, heredocs,
  `myk-pi-tools`, `statuspage.py`, `development/deploy-*.sh`, or `.dev/deploy-*.sh`) to block direct `test-runner` test commands. Under
  `"overrides"` that is all, and only when `test-runner` has a non-null `agent_overrides` entry or `agent_model` is set;
  under `"all"` it also blocks `gh` and mutating `git` commands (read-only `git` stays allowed). Logs deflections via `createLogger("enforcement")`
  (`specialist_delegation_blocked`)
- Subagent explicit model-override gate (`detectSubagentModelOverrideConflict` in `resolve-agent-model.ts`, wired
  pre-dispatch in `subagent-tool.ts` and cleared in `enforcement.ts`): before dispatching single, parallel `tasks[]`,
  or `chain[]` (sync or async), checks whether any step supplies an explicit `model` (or `provider/model`) whose
  resolved provider/model differs from a non-null `agent_overrides[agentName]` (`provider` or `model`) for that step's
  `cwd`. Interactive TUI sessions (`hasInteractiveTui(ctx)`) prompt via `bridgedUi.select` (`blockedKind: "permission"`)
  with `Allow once`, `Allow for this session` (session-scoped per `(agent, provider/model)`, preserved across `/reload`,
  cleared on `/forget-approvals` and session reset/switch/shutdown), `Use configured override instead` (strips the
  explicit override only for the conflicting step(s)), and `Deny` (with AFK deferral via `getAfkState` +
  `buildAfkDeferredApprovalNote`). Headless/non-TUI sessions (`!hasInteractiveTui(ctx)` — COMS peers, `--mode
  rpc`/`print`, subagents) fail closed with `isError: true`. Calls omitting `model`, matching `agent_overrides[agent]`,
  or targeting agents with no non-null `provider`/`model` override pass through with zero prompts. Logs blocks and
  approvals via `createLogger("subagent")`
- External-repo issue-rules pre-flight gate (`checkExternalIssueRulesGate` in `bash-policy.ts`, wired through
  `evaluateBashPolicy` and `enforcement.ts` `tool_result`): tracks per-session inspected external repositories keyed
  by canonical `<host>/<owner>/<repo>` (default host `github.com`, respecting `--hostname` and `GH_HOST`; strictly
  isolated per non-empty `sessionId`, failing closed when `sessionId` is null/blank, LRU-bounded to 64 sessions,
  cleared on non-reload `session_shutdown`). Inspections are recorded **only post-execution in `tool_result`**
  (`recordCompletedExternalIssueInspection`) when an unconditional, visible-output `GET` `gh api` call to
  `repos/<owner>/<repo>/contents/<issue-rule-path>` (`.github/ISSUE_TEMPLATE`, legacy `ISSUE_TEMPLATE.md`,
  `CONTRIBUTING.md`, `SECURITY.md`, `AGENTS.md`/`CLAUDE.md`) completes with non-empty non-error output or an explicit
  GitHub HTTP 404 Not Found (rejecting `HEAD`, `--silent`, stdout `>/dev/null`, conditional branches, auth/network
  failures, and org-only shortcuts). Blocks external `gh issue create`, `gh issue new`, and REST
  `gh api repos/<owner>/<repo>/issues` POST invocations (accounting for host equality, per-segment shell branches,
  subshells, pipelines, `cd`/`pushd`/`popd`/`env -C`, exported vs local `GH_REPO`/`GH_HOST`, `gh repo set-default`
  `remote.<name>.gh-resolved`, and malformed/dynamic targets) until that exact target repo is inspected in a prior
  completed command, while keeping same-repo issue creation allowed. Honest limits: GraphQL mutations (`gh api
  graphql`) and opaque scripts are not parsed at this layer. Logs blocks, inspections, and LRU evictions via
  `createLogger("enforcement")` (`external_issue_rules_blocked`, `external_issue_rules_inspected`,
  `external_issue_rules_inspections_evicted`)
- AFK `ask_user` hard-block & subagent presence protection (`enforcement.ts`, `ask-user.ts`, `afk-state.ts`,
  `subagent-child-spec.ts`, `subagent-tool.ts`, `async-agents.ts`): while AFK mode is active (global `~/.pi/afk.json`,
  Auto-AFK, session-local `/afk --local`, or inherited parent `--local` AFK), `enforcement.ts` hard-blocks `ask_user`
  in `tool_call` before `tool_permissions` or execution, and `ask-user.ts` returns `isError: true` as defense-in-depth.
  The tool stays active: a changed tool list makes most providers drop the prompt cache. `buildSubagentChildSpec` always sets `PI_AFK_READONLY_PRESENCE=1` on subagent
  children and propagates parent `--local` AFK via a live per-parent state file (`PI_AFK_LOCAL_FILE`, unlinked on
  deactivation/return, with `PI_AFK_LOCAL_ACTIVE=1` fallback; clearing stale local env vars when parent is inactive or
  in global AFK) so running subagents mirror parent local/global AFK without spurious global-AFK contradictions and
  immediately observe parent `--local` AFK release instead of staying stuck on a static spawn-time env snapshot.
  `readInheritedLocalAfk` only honors inherited local AFK in headless child sessions (`isHeadlessChildSession`), and
  `registerAfkState` scrubs `PI_AFK_LOCAL_*` / `PI_AFK_LOCAL_FILE` from child `process.env` at startup (while preserving
  `PI_AFK_READONLY_PRESENCE=1`) so subagent-spawned interactive PTY `pi` sessions (e.g. `e2e-tester`) read live global
  AFK while neither inheriting parent `--local` AFK nor clearing/overwriting real `~/.pi/afk.json`. Honest limit: opaque
  host processes that wipe their environment or write `~/.pi/afk.json` directly are not kernel-isolated outside Podman
  containment
- Subagent parent confirmation bridge (`subagent-confirm-bridge.ts`, wired through `index.ts`,
  `subagent-child-spec.ts`, `subagent-tool.ts`, `async-agents.ts`, and `enforcement.ts`): when an
  interactive TUI parent (`hasInteractiveTui(ctx)`) spawns a non-background sync or async subagent
  (never `fireAndForget`, cron, or dream), the parent issues a per-spawn 32-byte hex
  token over a `0o600` local Unix domain socket under its own `.pi/run/` (`0o700` dir, or an
  exclusive randomized `0o700` `mkdtemp` fallback dir when paths exceed `sun_path` limits). Tokens
  are verified via `crypto.timingSafeEqual`, limited to 1 in-flight `select` per token (`busy`),
  bounded to 64 KiB lines with sanitized/capped titles and options, revoked unconditionally on child
  exit/abort/phantom/timeout/kill/shutdown, scrubbed from inherited env in `buildSubagentChildSpec`,
  and stripped from child `process.env` into closure memory on adapter init so LLM `bash`
  subprocesses never inherit credentials. Subagent `enforcement.ts` security prompts (`bash`
  dangerous commands, `outside_cwd_access`, `restricted_folders`, `tool_permissions`) forward to the
  parent's `bridgedUi.select(..., { blockedKind: "permission" })` through a FIFO queue showing child
  `agent`, `mode`, and `cwd`, re-checking live `hasInteractiveTui` and `getAfkState` both before and
  after prompting, and returning parent AFK deferral notes. Bridge setup errors degrade cleanly to
  headless fail-closed spawns; headless parents, background spawns, nested children, and any
  transport/auth error fail closed (`undefined`); `ask_user` remains blocked in subagents.
- Remote script exec blocks (`remote_script_exec` in Stage B `bash-decision-stage.ts`, with deterministic static
  fallback `checkRemoteExecBlock` in `bash-policy.ts` via `evaluateBashStageBStatic` when `decision_model_enabled: false`
  or on decision-model error/timeout/malformed answer): when `decision_model_enabled: true`, the Stage B decision model
  verdict for `remote_script_exec` is authoritative on success (matching `outside_cwd`, `dangerous_command`, and
  `settings_or_restricted` so static regexes never override semantic classification; honest limit: an adversarial or
  erroneous model miss at `p < 0.5` is not second-guessed by the static regex path). When running static
  `checkRemoteExecBlock`, blocks `curl \| bash`, `eval $(curl)`, nested `$(bash -c "$(curl)")`, shell-executed
  single-quoted scripts (`bash -c 'curl ... | sh'`, `sh -c 'bash <(curl ...)'`, `eval '$(curl ...)'`), prefix
  assignments (`VAR=$(curl) cmd`), and path-prefixed exec (`/bin/bash -c`), while allowing a safe `VAR=$(curl ...)`
  capture followed by an unrelated interpreter/`eval` call (still blocking if exec consumes the captured var or reads
  untrackable stdin/file input), allowing purely local non-shell scripts whose single-quoted data literals mention
  `curl`/`wget` or contain JS template backticks (e.g. ``node -e 'const s = `curl ...`;'``), and allowing `curl`/`wget`
  piped into inline data parsers (`node -e/--eval/-p/--print`, `python[23]? -c/-m json.tool`, `ruby -e`, `perl -e/-E`,
  `bun -e/-p`, `deno eval`) when the inline code is statically free of dynamic-execution or process-spawn constructs
  (still blocking bare stdin execution, `sudo`, shell pipes, process substitutions, and inline `eval`/`exec`/`Function`/
  `vm`/`subprocess`/`child_process`/backtick/pipe-`open` bypasses)
- Working-directory boundary (`outside_cwd_access`, `outside_cwd_allowlist`, `outside_symlinks_cwd_allowlist`
  in `cwd-boundary.ts`, wired through `enforcement.ts`, `bash-decision-stage.ts`, and `subagent-child-spec.ts`): governed by
  `outside_cwd_access` (`"allow"` default, `"ask"`, `"deny"`, env `PI_OUTSIDE_CWD_ACCESS`; most-restrictive-wins
  `deny > ask > allow` between global and project layers; all three keys are agent-edit
  protected, with project allowlists honored only when `.pi/pi-config-settings.json` is untracked).
  Direct file/non-bash tools (`read`, `write`, `edit`, `grep`, `find`, `ls`, `subagent`, `coms_peer_spawn`, local-file
  `fetch_content`) always run deterministic Stage-A `realpathSync` (`evaluateCwdBoundaryStageAForFileTools`).
  `bash` tool calls run through `evaluateBashTwoStage` (`bash-decision-stage.ts`): Stage A always executes deterministic
  0 ms mechanics (rewrites, HMAC-SHA256 SQLite grants, allowlists, exact protected-branch/conflict/storage guards, and
  `buildEscapingSymlinkMap` + `augmentEscapingSymlinkMapForCommand` returning `inside_cwd: false` entries with `realpath`,
  `dangling`, and `allowlist_mode`); Stage B runs static bash scanning when `decision_model_enabled: false` (default) or
  one bundled 5-question decision call (`outside_cwd`, `dangerous_command`, `settings_or_restricted`,
  `blocked_agent_routing`, `remote_script_exec`) when `decision_model_enabled: true`, with automatic fallback to static Stage B on any error
  or timeout and `[decision-model: <provider>/<model>]` attribution on every approve/deny verdict. `secret-obfuscation.ts`
  and `stream-loop-guard.ts` remain 100% local/static.
- Indirect prompt-injection scanner (`untrusted-content.ts`): wraps external web/MCP/nested-`codemode` outputs in
  delimiter-neutralized `<untrusted_tool_result>` fences (`untrusted_tool_fencing`, default `true`). When
  `decision_model_enabled: true`, scans untrusted text with `prompt_injection` (`bool`/`noul`), injecting
  `[⚠️ PROMPT INJECTION DETECTED (confidence=0.XX)]` + `[decision-model: <provider>/<model>]` inside the fence when
  `prob >= 0.50` (and clean attribution on pass-through), falling back cleanly to static XML fencing on error/timeout.
  External scripts, `SKILL.md`, and `postinstall` hooks can also be pre-screened via `classifyExternalCodeRisk()`
  (`external-code-risk.ts`, 0–3 rubric) alongside — never replacing — full `security-auditor` reviews.
- Unified settings-mutation authority (`extensions/orchestrator/settings-authority.ts`, wired across `settings-tui.ts`,
  `settings-tools.ts`, `browser-ops.ts`, `pidash.ts`, `coms-wrapper.ts`, `cwd-boundary.ts`, `bash-policy.ts`,
  `pidash-server.ts`, `ws-hub/runtime-handler.ts`, and `ws-hub/machines-handler.ts`): low-level writers in
  `project-settings.ts` are unexported and single-sealed via `bindSettingsAuthorityWriters()` at module load; all
  runtime writes to `pi-config-settings.json` pass through `mutateSetting()` / `mutateSettingsTransaction()` with a
  non-forgeable private-symbol `SettingsMutationProof` (key-scoped for allowlist writes, evaluating the real
  `settings_set` approval choice) and fail closed (`forbidden`) in headless subagent/supervised-peer sessions.
  Settings-mutating `pi-ws-server` RPCs (`machines.{add,remove,set_enabled,rotate_token,sync}`, `runtime.command`
  `settings-set`) verify a short-lived, action-bound, role-bound, single-use HMAC-SHA256 `_settingsAuth` proof derived
  from `~/.pi/agent/.approval-hmac-key` (`0o600`, never in `process.env`, minted only from a verified proof; a session of a connected
  machine signs with the secret of its hub connection, #2378), and
  `pidash-server` requires both a validated same-origin `Origin` header and a RAM-only `HttpOnly; SameSite=Strict`
  `pidash_ui_session` cookie on `/ws/browser` before relaying `settings-set` — rejecting unauthenticated loopback
  `/ws/client`, `/ws/peer`, and `/ws/browser` sockets (e.g. `node -e`), other remote callers, supervised peers, and
  subagents with `forbidden`. `scripts/check-architecture.mjs` (`single-settings-authority`) mechanically forbids
  direct, aliased, destructured, or dynamically loaded calls to low-level settings writers and direct or computed-path
  filesystem mutations targeting `pi-config-settings.json(c)` outside the single authority. Honest limit: as noted
  below, opaque local host processes running as the same OS user without Podman containment are not kernel-isolated
  from raw filesystem access to files owned by that UID.
- Settings file and shell writes in `bash` (`settings-target.ts`, called from `evaluateBashStageA`): a write by `>`,
  `>&`, `tee` or `sponge` is judged by the file it goes to. The guard works out every value that the written word can have, and
  blocks the write when one of them can be `pi-config-settings.json(c)` or a link to it. Other words in the command, such
  as `mv` in a commit message, do not count. A word that is not known stays blocked: for example a name set by `eval`,
  `.pi/tmp/$X` with an unknown `$X`, or a name that a command prints (`> $(cmd)`), except from `mktemp`. Honest limits:
  with an unknown folder (`$D/result.json`) only the file name is checked, so a link that was already in that folder is
  not seen; `T=$(cmd); echo x > $T` is only checked when the command also names `.pi` in a variable or in the target, and
  so is a variable that `source` or `read` sets. After an `eval` that can set the variable of the target, its value is not
  known. Harmless but blocked: `L=a.log; eval "$(cmd)"; make > $L`, because `cmd` can print any code (set `L` after the
  `eval`), and a one-line loop or `if` that runs a program with the
  argument `eval`, by name or in a variable (`for i in 1 2; do $A eval x; done; echo x > $S`), before a write to a
  variable. `eval` counts as the one of the shell there. On separate lines it runs.
- Settings file and Python/Node code in `bash` (`interpreter-writes.ts`, called from `evaluateBashStageA`): code given to
  Python, Node, `tsx`, Deno or Bun, inline or as a heredoc, is blocked when it writes `pi-config-settings.json` or starts
  a program that does. It follows variables, parameters, joined strings, `sys.argv` and environment variables. Reading
  the file and text that only mentions it stay allowed. A settings file in a temporary folder is blocked too, because it
  cannot be told apart safely: put such test code in a file with the `write` tool. Honest limits: the check
  reads the code as text, so it misses a file name put together from parts of the name, a renamed function
  (`w = fs.writeFileSync`), `eval`, scripts that are already on disk, and other languages such as Perl and Ruby.
- Working-directory boundary exemptions & limits:
  Pi's own folders (`pi-own-paths.ts`) stay usable: global skills, agents, prompts and the project's memory for
  reading and changing; logs, installed packages, extensions and the project's own sessions for reading and running
  scripts. Skill and agent files an agent writes there act in later sessions of every project. Logins, settings and
  other projects' sessions stay guarded. Enforcement is tool-layer + explicit `bash` path checks on all platforms — no
  OS-level or kernel containment at this layer. Honest limits: opaque scripts/programs launched by
  `bash` (anything whose effects aren't captured by explicit argument/path checks) are not
  kernel-contained on the host — they can still write files outside `cwd` (including
  `.pi/pi-config-settings.json` inside `cwd` or host files) or contact host daemons (D-Bus, Docker,
  Podman) via default endpoints without naming an external path. For stronger OS-level isolation,
  users must explicitly opt into `coms_peer_sandbox: "podman"` (`coms_peer_spawn` launches a
  native host process by default), and even Podman peers retain writable mounts for the workspace,
  shared `.pi/{memory,data}`, and peer coordination state.
- Runaway loop guards: blocking of open-ended `while`/`until` sleep loops and of very long sleeps in `bash-policy.ts`
  (`enforcement_loop_sleep_threshold_s` / `enforcement_sleep_threshold_s`, orchestrator only) and streaming
  repetition / missing-`<EOS>` hallucinated role-turn abort in `stream-loop-guard.ts`; repeated identical bash
  commands are intentionally allowed (no consecutive repeat-command block). The second call in a row that does
  nothing (`true`, `return "ok"`), or the first when its message also has text, and the same status question again
  (`async_status`, `TaskList`, …) end the turn (`idle-turn-guard.ts`)
- `comment_signature`: injects `Assisted-by: PI (<model>)` into `gh pr|issue create|comment|edit` `--body` / heredoc (`injectGhBodySignature`)
- Conflict handoff: in the orchestrator, `git add` / `git restore` / `git rm` / `git update-index` / `git reset` /
  `git checkout --ours|--theirs` and the `--continue` / `--skip` / `--quit` flags of
  `merge|rebase|cherry-pick|revert|am` are blocked while `git ls-files --unmerged` is non-empty, and a
  command that starts one of those sequencers and then stages in the same line is refused before the
  index is even read (`createsAndResolvesConflict`). `myk-pi-tools conflicts` may only
  `show` and `check` there (`resolvesWithConflictsTool`). Reads and `--abort` stay allowed. The refusal carries a
  message pointing at the `conflict-resolver` agent (`isConflictResolutionCommand`, `listUnmergedFiles`);
  `resolveEffectiveCwd` resolves quoting before boundaries and applies chained `cd`s in shell order, with
  `git -C` overriding both; conflict enforcement asks `conflictCandidateDirs` for every directory git could
  run in — per-subshell directory stacks, chained `-C` values, conditional `cd`s — and blocks when any is
  conflicted, refusing outright when a Git env var selects the index

- Review-lesson write-time injection: `before_agent_start` returns a non-displayed `review-lessons-turn-context`
  turn message (`review-learning.ts`, keeping `systemPromptOptions.sections` cache-stable across turns) — path
  extraction is mechanical (prompt path regex + `git diff --name-only main...HEAD`),
  queries are sync with timeouts, no model calls. Omitted entirely when the query is empty (zero tokens on
  unaffected runs); gated by `review_learning`; never throws (other `before_agent_start` handlers must not stall)

- Review-lesson first-write hint + subagent task rewrite: in `review-learning.ts`, a `tool_result` handler appends
  the findings block to the first write/edit of a path not covered by prompt extraction (once per path per session,
  one-liners after the first full block), and a `tool_call` handler mutates the subagent `task` argument in place to
  carry the block to specialists (who receive no memory injection). Both omit-when-empty and gated by
  `review_learning`

Inventory a project’s code-tier memories:

```bash
# Human-readable inventory (code-tier + injected counts)
uv run myk-pi-tools memory status

# Or raw scores:
# Preferred: use the CLI
uv run myk-pi-tools memory status

# Or raw scores (SQLite):
sqlite3 .pi/data/state.db "SELECT payload FROM kv_state WHERE store_key='memory-scoring'" \
  | jq -r '.entries | to_entries[] | select((.value.trigger and .value.action) or .value.verifier) | .key'
```

## Injected tier (LLM)

- Situation report sections (preferences, lessons, mistakes, …)
- Vector / session-history auto-injection
- Package rules `rules/00-69`, user `~/.pi/agent/rules/70-89`, project `.pi/rules/90-99`

## Aspirational / propose-only

- Dream skill suggestions that were not written under `.pi/skills/`
- Docs that describe desired behavior without a matching hook

## Path into the code tier

The live agent adds enforcement with `memory_add(trigger=…, action=…)` when the rule is mechanical. Nothing upgrades an
existing memory to an enforced one in the background.

See also: `docs/memory-architecture.md`, `rules/36-memory-reference.md`.
