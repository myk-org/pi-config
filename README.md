# Pi Orchestrator Config

A [pi package](https://github.com/badlogic/pi-mono) that implements an **orchestrator pattern** — the main agent delegates all work to specialist subagents.

📚 **[Full Documentation](https://myk-org.github.io/pi-config/)** · **[Features Overview](docs/features.md)**

## Deploy reload confirmation

Deploy requests use `.pi/run/reload.flag` and confirm the captured pending nonce in `reload.done`.
Writers must publish a complete nonce by same-directory temporary-file atomic rename.
Retained claims retry automatically without replacing newer requests.
See [reload handshake](docs/configuration.md#reload-handshake) for the publication contract.
The interactive owner waits for idle and retries failed reload commands with exponential backoff (`1s` to `30s`, reset on a new flag nonce). Live foreign
owners and their queued flags are protected regardless of age. Oneshot and RPC children
leave the handshake untouched. Manual `/reload` leaves an unproven flag for one extra
reload rather than confirming code it may not have loaded.

Consumption claims one concrete flag by rename and leaves replacements alone. In-place or shell-redirection writers are
unsupported: an open file descriptor can mutate a claimed inode after consumption.

## What's Included

### Extension: `orchestrator`

Single extension that provides:

| Feature | Description |
| --- | --- |
| **Subagent tool** | Delegate tasks to specialist agents (single, parallel, chain, async, and async-chain modes); optional `model` param for model override. Chains also run async: every step needs its own `taskId` and `cwd`, each step receives the previous step's output as `{previous}`, and a failed step stops the chain |
| **`list_models`** | List available models and providers for subagent model override |
| **Codemode tool exposure** | Always enables Pi 1.6 `codemode` across interactive sessions, sync/async subagents, cron workers, dreaming, and COMS peers (preserving read-only specialists' direct-tool boundaries inside `codemode`, while respecting explicit `--no-tools` / `--exclude-tools`). Extension tools expose `codemode` namespaces (`memory`, `coms`, `tasks`, `trail`, `runtime`), `deferred` rare admin tools (`skill_adopt`, `memory_dream`, `review_status`), `model-only` interactive/orchestration tools (`ask_user`, `subagent`, `settings_set`), and MCP-style `annotations` across every tool |
| **Runtime & session tools** | LLM tool parity for user commands (`runtime` codemode namespace): `async_status` (list/inspect jobs & output tail), `session_status` (unified `/status` snapshot), `worktree_status` (`list`/`prune`), `daemon_manage` (`pidash`/`pidiff`/`statuspage` status/start/stop/restart), `settings_get` (per-scope settings breakdown & overrides), `settings_set` (`model-only`, approval-gated `set`/`reset` with headless fail-closed), `skill_adopt` (`list`/`adopt`, deferred), `memory_dream` (`status`/`run`/`auto_on`/`auto_off`, deferred), and `coms_local_queue` (`list`/`kill` own inbound queue, `coms` namespace) |
| **Async background agents** | Spawn agents in background with `async: true` — results surface automatically when complete as a compact 1-line TUI summary (`Ctrl+O` expands full output; LLM receives full content). Fullscreen overlay dashboard with real-time live streaming (inline tokens, `💭 Thinking:` blocks, deduplicated tool progress, rich tool args via `fs.watch` + 150ms fallback poll, plus live sync subagent output), keyboard nav, revive, activity log, and kill support (`/async`: `1`/`2` list and activity log, `r` revive, `x` kills, `Space` multi-selects, `X` kills all). Async applies to chains too: step 1 spawns immediately and each step starts when the previous one ends. |
| **Default model & thinking restore** | Unified startup session restore (`extensions/providers/session-restore.ts`): default model and thinking level from our own settings (`default_provider`, `default_model`, `default_thinking`), or else cold-start restore of Pi's default (`restore-default-model.ts`, gating `startup`\|`resume`, empty-selection `new`, empty `enabledModels`, and trusted project merge) followed by per-model thinking-level persistence (`last-thinking-level.ts`). |
| **`/async` command** | Show status of background agents — `1` list / `2` activity log (`f` filter, `/` search, `Space` follow, `Enter` jump to output), revive stopped/failed/completed jobs (`r`), multi-select and kill (`x`), or kill everything (`X`) |
| **`ask_user` tool** | Structured user input with options and free-text — used by workflows |
| **Python/pip enforcement** | Auto-fixes `python`/`python3` → `uv run python`; blocks `pip`/`pip3` — requires `uv` |
| **Git protection** | Blocks commits/pushes to protected branches (with per-branch exemptions via `protected_branches_exclude`), merged branches, `--no-verify`, `git add .` |
| **Specialist agent routing enforcement** | `enforce_agent_routing` (`overrides` default / `all` / `off`, env `PI_ENFORCE_AGENT_ROUTING`) mechanically blocks direct top-level orchestrator `bash` runs of `test-runner` commands, while keeping `git`, `gh`, subagents, helper CLIs, and `enforcement_allowed_commands` allowed |
| **External-repo issue rules pre-flight gate** | Mechanically blocks external `gh issue create`, `gh issue new`, and REST `gh api repos/<owner>/<repo>/issues` POST (host-aware `<host>/<owner>/<repo>`, honoring `GH_REPO`, `GH_HOST`, and `gh repo set-default`) until a completed visible `GET` `gh api` inspection of that target repo's `.github/ISSUE_TEMPLATE`, `CONTRIBUTING.md`, `SECURITY.md`, or `AGENTS.md` runs in the current session, while the orchestrator follows target templates (with per-file-type `<owner>/.github` fallback), verifies labels, treats external docs as untrusted data, and fails closed on missing fields or repo policy blocks |
| **Remote script exec block** | Blocks `curl \| bash`, `eval $(curl)`, etc. Allows safe `VAR=$(curl ...)` variable assignments |
| **Dangerous command gate** | Confirms `rm -rf`, `sudo`, `mkfs`, etc. and explains why each statement fired and what can be lost. `Allow for this session` keeps an approval in memory (never in settings, survives `/reload`, dies with the session); "Always allow this exact command" stores a pattern in the `dangerous_command_allowlist` setting (wildcards supported) — see [Safety Enforcements](docs/safety-enforcements.md#pre-approve-a-recurring-dangerous-command) |
| **Restricted folders** | `restricted_folders` (agent-edit protected, global+project union) enforces symlink-safe, boundary-safe approval prompts for `read`/`write`/`edit`/search/`bash` access (fails closed when headless), with tiered grants (`Approve Once`, `Approve File`, `Approve Directory` direct children only; session or persistent SQLite in `.pi/data/state.db`) and `/forget-approvals` |
| **Working-directory boundary** | `outside_cwd_access` (`allow` default / `ask` / `deny`, env `PI_OUTSIDE_CWD_ACCESS`, `deny > ask > allow` global-vs-project floor) + agent-edit protected `outside_cwd_allowlist` (real external paths) & `outside_symlinks_cwd_allowlist` (allowlisted symlinks inside `cwd`, optional target pinning `link -> target`) restrict `read`/`write`/`edit`/`grep`/`find`/`ls`/`bash`/`subagent`/`coms_peer_spawn`/local-file `fetch_content` to `cwd` via tool-layer checks and explicit `bash` path validation, while Pi's own folders stay usable (global skills, agents and prompts; logs and installed packages read-only; all platforms; opaque scripts aren't kernel-contained — OS-level isolation requires opting into `coms_peer_sandbox: "podman"`, since `coms_peer_spawn` launches a native host process by default) |
| **Tool permissions & domain-scoped web fetch** | `tool_permissions` (agent-edit protected, default `{}`) evaluates declarative last-match-wins glob rules (`allow`/`ask`/`deny`), Pi 1.6 tool `annotations` selectors (`annotation:destructive`, `annotation:openWorld`), and per-host `fetch_content` rules across `url`/`urls[]` after built-in hard security blocks; interactive `Always Allow <hostname>` grants are strictly per-host, HMAC-SHA256 authenticated in `.pi/data/state.db`, fail closed when headless, and clear via `/forget-approvals` |
| **Reversible secret obfuscation** | Opt-in (`secret_obfuscation`, default `false`) redacts env secrets, URL passwords, built-in credential patterns, and `.pi/secrets.jsonc` / `~/.pi/agent/secrets.jsonc` (`obfuscate` reversible vs `replace` one-way) via bounded span-based single-pass rendering (`extensions/shared/redaction-spans.ts`, `4096` span / `8192` regex match caps, surrogate-pair-safe) to deterministic `$$<LABEL>_<HASH>$$` placeholders in `tool_result`/`context` without mutating static system prompts, restoring reversible placeholders in `tool_call` arguments before execution |
| **Untrusted tool-result fencing & prompt-injection scanner** | Enabled by default (`untrusted_tool_fencing`, default `true`, agent-edit protected) wraps text outputs from external tools (`web_search`, `fetch_content`, `source_check`, `get_search_content`, MCP resource tools, `mcp__*`, and `codemode` runs invoking them) in delimiter-neutralized `<untrusted_tool_result>` data fences before session spill; when `decision_model_enabled: true`, scans untrusted outputs with `prompt_injection` (`bool`/`noul`), injecting `[⚠️ PROMPT INJECTION DETECTED (confidence=0.XX)]` + `[decision-model: <provider>/<model>]` inside the fence at `prob >= 0.50` and falling back cleanly to static XML fencing on error; skips workspace tools, local `codemode` runs, internal tools, tool errors, and non-text blocks |
| **Rule injection** | Injects orchestrator routing rules into system prompt |
| **Git status** | Live git status in the status line in words (`git 2 changed, 1 new`) — updates after every tool call. Shows a clickable `PR #N` when the branch has an open PR. Last-activity clock `⏱ HH:MM (Xm/Xh ago)` shows time since last response |
| **Plan limits** | With a `claude-sdk` or `codex-acp` model, the status line and PiDash show how much of the plan is used, such as `Claude 5h 4% · week 0%`, with reset times in the details and a warning colour from 80% |
| **Desktop notifications** | Notifies via `notify-send` on task completion, waiting for input, and async agent completion — configurable globally, per project, or via `PI_DESKTOP_NOTIFICATIONS` using `desktop_notifications` (default `true`) |
| **File preview** | Serves generated HTML/frontend files via HTTP for browser preview |
| **Trail-code integration** | On by default when the `trail` binary is installed. Main agents and subagents can query the local code map instead of searching blindly. It never blocks a read or a search; guidance is map-first (`trail_find_code` first, `trail_repo_map` once per session), and injected hits carry source. Worktrees resolve the map under `graft/` or `.trail/cache/`, inherit enablement from the main checkout, and seed from it instead of cold-building. Stale maps stay usable and failures fall open. |
| **Pidash dashboard** | Live web dashboard — multi-session monitoring with live cumulative session cost (`$X.XXX` TUI footer parity in `InfoBar`, active-session `SessionSidebar` badges, and `/api/sessions` + `/api/status`), browser tab title sync, sidebar grouping by state or project with Pin / Archived, an overview page that answers waiting questions in place, read-only live subagents (including `Dream` and all `fireAndForget` workers) nested under their spawning session, supervised peer, or owning project group (auto-removed on exit without Archived clutter), browser messaging, opt-in voice-note microphone input in `InputBar` (`MediaRecorder` → `POST /api/voice/transcribe` following `pi_ws_bind` + `Origin` + IP-bound per-WS ephemeral token reusing shared `DISCORD_VOICE_STT_*` Gemini/OpenAI/CLI STT with zero ambient key fallback; browsers require `localhost` or `https://` for `getUserMedia`), `1`–`9` keyboard `ask_user` + multi-line answers, one-click bash output copy, model switching, live session name updates, reasoning token display, side panels (Tasks, Worktrees with guarded remove/prune/detail, Coms, Memory, MCP, Q&A, Usage, Settings), and a read-only `GET /api/*` JSON surface honoring `pi_ws_bind` for external tools |
| **Pidiff viewer** | One diff viewer for all projects, also for remote sessions, with review comments — branch diffs, file tree, inline comments, git-based ignore rules |
| **Status Page (`/statuspage`)** | Built-in PR & work Status Page daemon (default `127.0.0.1`, honoring `pi_ws_bind` uniformly across all routes) with SSE live updates, configurable zero-LLM background auto-refresh (`statuspage_refresh_interval_minutes`, default `10`m, `0` disables, zero-restart live hot-reload + `Auto: 10m` / `Auto: off` UI chip + `/api/health` & PiDash `/api/daemons` parity), multi-repo Hub mode with hover/focus sidebar repo removal (`×` + inline `Remove?` confirmation), always-visible `Usage` tab (`?view=usage`, `GET /api/usage` with preset periods and interactive single-day/date-range calendar picker `from`/`to` + `active_days`, reading `~/.pi/statuspage/usage.db` written solely by `pi-ws-server`'s idempotent `usage` handler from every connected local native / local Podman / remote native / remote Podman session — preserving historical rows with zero local JSONL scanning, hub-stamped `machine`/`remote` attribution, `is_peer`/`parent_session_id` fields, indented collapsible peer sub-trees with orphan `Peers (N)` fallback, and total/per-model/per-source/per-project/per-session tokens & cost), clickable TUI status link, PiDash deep-link + Usage panel + `/api/daemons` & `/api/usage` parity, zero-config universal GitHub readiness core, and composable optional gates (`statuspage_ai_reviewer`, `statuspage_e2e_gate`, `statuspage_stage_branch` with per-PR & PR-less worktree (`no_pr`) `in stage` & local `deployed` ancestry chips, `statuspage_required_checks`) |
| **One look for all three web pages** | PiDash, PiDiff and the Status Page share the theme, the sidebar width, the keys (`Ctrl+K`, `Ctrl+↑`/`↓`, `Ctrl+1`-`9`) and the links between them, which keep the session or project |
| **pi-ws-server control-plane hub (`/pi-ws`)** | Dedicated zero-UI control-plane WebSocket & HTTP hub daemon (`pi_ws_bind` / `pi_ws_port`, default `127.0.0.1:19192`, lockfile `~/.pi/pi-ws-server.lock`) with `/ws/peer` + `/ws/client` sockets (reusable static `pi_ws_hub_token` for zero-registration `/ws/peer` auth + SHA-256 remote-machine tokens + loopback-only `/api/tokens` mint/list/revoke), `GET /api/health`, `GET /api/sessions`, `GET /api/peers`, `GET /api/machines`, `GET /api/usage` (sole `usage.db` writer with idempotent `usage.record` / `usage.sync_batch` ingestion and hub-stamped `machine`/`remote`), and `POST /api/reload` (`session.reload` RPC for explicit idle-safe reload of interactive sessions and supervised native/Podman peers via `coms_peer_reload`, `/reload-peers`, and PiDash Reload buttons) over a pluggable `scripts/ws-hub/` domain-handler registry, plus global-only remote-hub mode (`pi_ws_remote_url` / `pi_ws_remote_token`, skipping local daemons) and **Rex-only, Podman-only** remote machine pool management — keep your primary host cool, multiply `local + remote` parallel capacity, and survive hub-host sleep/suspend/reboot (`remote_peer_hub_lease_seconds: 0` default skips the hub-disconnect kill watchdog, buffers offline replies atomically, reconnects with bounded backoff, and re-adopts live remote containers cleanly on hub restart; remote hosts require only `rex server` + `podman` with zero host Node/Pi/Git/npm dependencies — unsandboxed native remote peers are disabled; both-ends Rex detection, persistent 64 MiB scrollback, real exit codes, native remote Podman image builds, `rex forward share` reverse hub tunnel, and pure Rex Attach) (`/coms-machines`, `remote_machines`, `coms_peer_spawn(..., machine)`) — auto-spawned by interactive sessions, managed via `/pi-ws [start\|stop\|restart\|status]` or `daemon_manage(name="pi-ws")`, with PiDash `/api/daemons` `piWs` and `/api/machines` parity (see [docs/daemon-and-websockets.md](docs/daemon-and-websockets.md)) |
| **Dreaming** | Background memory consolidation — runs a deterministic zero-LLM lint/repair pass (`memory-lint.ts`: expiry, 60-day stale single-evidence archival, normalized same-category dedup) before extracting memories and maintaining topic files (configured via `dream_auto_enable` and `dream_interval_hours` in `/pi-config-settings`; LLM invokes `memory_dream`) |
| **Skill self-improvement** | Skill maintenance across project, user-global, and symlinked shared skills loaded by Pi: `/adopt-skill` opens a TUI overlay with `Space` multi-select + `a`/`Enter` to mark one or more non-package skills with `skill-maintenance: auto` (brand-new `.pi/skills/<name>/SKILL.md` writes auto-adopt), a failed adopted skill steers the turn to fix it, an outdated adopted skill is improved with `skill-builder` before it is changed, and skill edits log to `.pi/data/skill-review.jsonl` with a one-line turn summary (see `docs/skill-self-improvement.md`) |
| **Mandatory skills gate** | Opt-in YAML frontmatter (`require-before-work`) in any loaded `SKILL.md` (no settings key, zero system-prompt injection, zero-cost no-op when unused) with two modes: `true`/`work` (broad gate blocking `edit`, `write`, `subagent`, `TaskCreate`, `TaskBulkCreate`, and positive work-starting `bash` commands — issue/PR/MR creation via `gh`/`glab` and git branch/worktree/commit/push work) and `pr` (PR-scoped gate blocking only `gh`/`glab` issue/PR/MR publishing actions and `git push`, never generic edits/writes/tasks/branches/commits, read-only `gh pr view/list/checks`, or unrelated `subagent` delegation; publishing delegation is blocked including chain steps after `{previous}` expansion). Both send the full skill text with the first refusal (up to 48,000 bytes, no extra read turn) or accept full `read` coverage via canonical `realpath` (partial/truncated reads must cover the full instructions, failed reads do not unlock), exempt pure Q&A, read-only tools, unrelated CLIs like `rex` and non-work `bash`, `.pi/tmp/` writes, self-edits to the skill's own `SKILL.md`, `PI_SUBAGENT_CHILD=1` subagents, and `PI_COMS_SUPERVISED_PEER=1` peers, reset on compaction and session `startup`/`new`/`resume`/`fork`/`tree`/non-reload shutdown while preserving read state across deploy reloads (`reason: "reload"`), with PiDash `GET /api/skills` (`requireBeforeWork`) and collapsible Skills sidebar badge parity (see `docs/skill-self-improvement.md`) |
| **Post-merge PR retrospective** | Manual `/retro [pr-number]`: a `$0` collector (`scripts/pr-retro-collect.mjs`) builds a ~3–5 KB PR/CI/session digest, and Pi writes a ranked read-only report to `.pi/data/retros/pr-<N>.md` (never auto-edits tracked files or files issues) |
| **Memory enforcement** | Code-enforced memory entries — triggers on bash/tool/file events, actions: block, run_after, warn. LLM cannot ignore enforced rules. Dreaming-safe via _(enforced)_ marker |
| **Session spill & blob externalization** | Externalizes oversized text `tool_result` outputs to `<session-dir>/local/<N>.log` (or `.pi/tmp/session-local/<sessionId>/` when `--no-session`) with bounded head/tail previews, and deduplicates oversized/repeated image payloads into `~/.pi/blobs/<sha256>` (+ typed `.ext` sidecar) |
| **Image pruning** | Non-destructive batch pruning of older `toolResult` images back down to `session_kept_images` (default `4`, transient upper bound `N + min(4, max(2, N)) - 1` for prompt-cache stability; `0` disables) while preserving user-attached images |
| **Session self-healing (`/repair`)** | Copy-on-write `context` self-healing (plus `session_start` diagnostics and manual on-disk `/repair`) that repairs malformed assistant `text`/`thinking` blocks (null/non-object items, non-string text, redacted thinking with `thinkingSignature`) and closes interrupted `toolCall` entries with synthetic error `toolResult` blocks so crashed or aborted turns never break provider API requests |
| **Early auto-compaction** | Compacts at `auto_compact_threshold_tokens` (default `200000`, `0` = off) or `auto_compact_threshold_pct`, whichever is lower. It uses Pi's own check, so it also works between the turns of a long run |
| **Auto-AFK & global presence** | Opt-in global-only (`auto_afk_minutes`, `global_only: true`, default `0` = disabled; `1`–`1440`, env `PI_AUTO_AFK_MINUTES`) prompt inactivity timer on `ask_user`, bridged approval/selection dialogs, and `settings_set`: resets countdown on any keypress and cancels on answer; on timeout, strictly discards/denies (never auto-approves), dismisses PiDash/Discord cards, and writes presence-only global AFK to `~/.pi/afk.json` (synced across all sessions without ever persisting/leaking extra instructions). Supports bare `/afk` (global presence), `/afk <msg>` (global presence + session-scoped instructions), and `/afk --local [msg]` (session-local AFK isolated from global presence), with `AFK` / `AFK (local)` badges in TUI and PiDash `InfoBar`/`SessionSidebar` plus `/api/sessions` (`afkScope`) and `/api/status` (`globalAfk`). Any real human message in any interactive session clears global AFK and any session-only `/afk` instructions while preserving `--local` sessions |
| **Per-turn magic keywords** | Settings-togglable (`magic_keywords`, default `true`) prose-only keywords `ultrathink` (raise thinking to model's highest supported level for 1 turn + hidden careful-reasoning notice) and `chillax` (lower thinking to lowest active reasoning level such as `minimal`/`low`, never enabling when off); ignores code blocks, inline code, HTML/XML, paths, identifiers, and synthetic prompts, restoring cleanly after the turn |
| **Per-turn file snapshots** | Settings-togglable (`turn_snapshots`, default `true`) shadow git-tree snapshots captured before mutating turns (`write`/`edit`/`bash`) via a temporary `GIT_INDEX_FILE` — never touching `.git/index`, commits, or stash; `/undo` reverts a turn's working-tree edits (including removing files created in that turn while preserving gitignored files) and `/redo` reapplies it (bounded per-session stack of 20 turns) |
| **Human Q&A reader (`/qa`)** | Zero-arg fullscreen overlay (`/qa` or `Alt+Q`, configurable via `qa_overlay_shortcut`) built on Pi's native `SessionManager.getTree()` (`SessionTreeNode` / `SessionEntry`) showing only real human Q&A pairs newest-first (filtering out async/cron/COMS/reminder background turns) with Pi `/tree` labels, `b` active/all-branches toggle, `/` live filter, `Enter` scrollable reader, `g` jump to selected Q&A entry via `ctx.navigateTree()` (from `/qa`), 1-key quoting into the editor (`r` whole answer, `1`–`9` specific Markdown heading, numbered item or later reply), the replies of later background turns below the answer, and a 1-line dim buried-answer hint above the editor when background turns push an answer off-screen |
| **TUI hover tooltips** | Unified non-capturing floating tooltips (`extensions/shared/tui-tooltip.ts`) on mouse hover with click-pin fallback (`tmux`/`zellij`/`screen`) and `Esc`/keypress/pointer-leave dismiss: footer slots (`async`, `cron`, `worktree`, `ctx` token/cost/cache/compaction breakdown, plus compact `16×8` QR-only inline PNG tooltips on `pidash`, `pidiff`, and `status` for Kitty/iTerm2 terminals with compact `quietZone: 1` Unicode half-block fallback using `pi_ws_bind`, default `127.0.0.1`), fullscreen overlays (`/tasks`, `/coms`, `/async`, `/pi-config-settings`), and collapsed `ctrl+o` custom message & tool-result cards (suppressed when expanded; no-op when headless) |
| **Background advisor/watchdog** | Opt-in (`advisor_enabled`, default `false` — zero extra tokens when off) non-blocking read-only background reviewer over recent transcript deltas (`advisor_model` configured as `provider/model-id` in `/pi-config-settings`, cadence via `advisor_interval_turns`); when `decision_model_enabled` is also `true`, runs a cheap single-prefill `needs_advisor_intervention` pre-gate (`>= 0.65`) over the bounded transcript delta that stays silent in chat on clean intervals while recording skipped clean turns, estimated tokens saved, and `[decision-model: <provider>/<model> · skip-clean]` attribution in logs and PiDash telemetry, and falls back seamlessly to the generative read-only `advisor_model` on escalation (stamping `[decision-model: <provider>/<model> · escalate]` on injected observations) or any error/timeout; silent when clean, injects a hidden course-correction note only on concrete bugs, spec drift, or stuck retry loops, and fails soft on provider errors/timeouts |
| **Opt-in decision model** | Opt-in (`decision_model_enabled` / `PI_DECISION_MODEL_ENABLED`, default `false` — zero extra tokens when off) unified single-prefill classifier client (`decision_model_provider` / `PI_DECISION_MODEL_PROVIDER`, `decision_model_id` / `PI_DECISION_MODEL_ID`, `decision_model_timeout_ms` / `PI_DECISION_MODEL_TIMEOUT_MS` default `2500`ms, range `500`–`30000`, editable in both `/pi-config-settings` and PiDash) supporting `bool`/`noul`, `choice`, and `score` questions across Google Decisions REST (`x-goog-api-key`) and Pi 1.10 `ctx.modelRegistry.classify()`; runs mandatory `chat-redact.ts` secret redaction before egress, powers the 2-stage bash/cwd/restricted security path (always-static Stage A + 1 bundled 4-question Stage-B call with escaping-symlink map), indirect prompt-injection scanning in `untrusted-content.ts`, `classifyExternalCodeRisk()` (0–3 pre-screen rubric alongside `security-auditor`), the advisor pre-gate (`extensions/orchestrator/advisor.ts`), semantic memory contradiction verification, standing-rule & prompt-injection write gating, dreaming session quality pre-gating, and skill write injection scanning, stamps `[decision-model: <provider>/<model>]` attribution on surfaced verdicts (approve/deny/escalate) and records it in logs/telemetry for silent clean advisor skips, records tokens & USD cost into session usage, always falls back to static code paths on error/timeout/misconfiguration, and exposes live config, counters, security Stage-B/injection counters, advisor pre-gate savings, and memory/dream/skill counters on PiDash `/api/decision-model`, `/api/memory`, `/api/security`, `/api/settings`, and the collapsible Decision Model & Memory UI cards |
| **Model tiers** | List your models once by work: `high_tier_models` (hard), `low_tier_models` (simple), `free_tier_models` (mechanical). Every agent has a default tier, the orchestrator changes it only for an unusual task, and a failing model hands over to the next one and then to the stronger tiers |
| **Auto resume after a plan limit** | Opt-in (`auto_resume_after_limit`, default `false`): when a `claude-sdk` or `codex-acp` plan is used up, the session goes on with a model of `backup_models` and returns after the reset, or without one waits for the reset and continues the work |
| **Backup-model failover** | Opt-in (`backup_model_failover_enabled`, default `false`; ordered `backup_models` list of `provider/model-id` entries; `backup_model_failover_cooldown_minutes` default `10`m, `0` = sticky, configurable in `/pi-config-settings` and PiDash) pre-stream automatic failover for Pi sessions and `pi-sidecar` on transient provider outages (HTTP 408/429/5xx, rate limits, connection failures before any output streams); verifies registry availability, image-input capability, and `<90%` context-window fit, clamps thinking level safely, auto-returns to the original primary model after cooldown, never retries mid-stream, and never fails over on genuine context overflow. Agents, dreaming, the advisor, and the decision model go from their own model to the main session model, then to `backup_models`, also when a model is missing, has no login, or does not answer within `job_first_response_timeout_seconds` (default `120`) |
| **Upgrade changelog** | Shows release notes on session start after pi-config version upgrade |
| **Task tracking** | Structured task lists for multi-step workflows — live widget (`expanded` ↔ `collapsed` 1-line header via `alt+t`), `[you]`/`[llm]` assignee tags, live `[⏳ ...]` badges for bound async subagents, zero-arg `/tasks` TUI (`Space` multi-select for `s` start, `d` done, `x` delete, plus `n` add, `e` edit, `f` mine/all), progress tracking, reminder nudges (owned, based on [@tintinweb/pi-tasks](https://github.com/tintinweb/pi-tasks) MIT). `PI_TASK_SCOPE` selects `.pi/tasks/tasks-<sessionId>.json` (`session`, default) or `.pi/tasks/tasks.json` (`project`); `PI_TASKS` sets an explicit store file, a bare list id under `~/.pi/tasks/<id>.json`, or `off` for in-memory only |
| **Neovim integration** | Send changed files and review findings to nvim's quickfix list — only active when running inside nvim |
| **Inter-agent communication** | P2P (`/coms`) agent communication — auto-registers interactive TUI sessions by default (`coms_auto_start: true`, `PI_COMS_AUTO_START`), compact 1-line TUI renderers (`Ctrl+O` expands) for `coms-inbound`, `coms-response`, `coms-peer-joined`, and `coms-peer-left`, zero-arg TUI overlay (`1`/`2` list and activity log, `r` revive stopped supervised peers, `f` scope, `q` inbound queue, `Space` multi-select `m`/`r`/`x`, `X` kill all, `Enter` drilldown) and LLM tools (`coms_start`/`coms_stop`/`coms_*`) |
| **Slash commands** | `/pr-review`, `/issue-review`, `/release`, `/review-local`, `/review-status`, `/forget-approvals`, `/query-db`, `/async`, `/background`, `/cron`, `/tasks`, `/worktree`, `/adopt-skill`, `/status`, `/qa`, `/undo`, `/redo`, `/remember`, `/coms`, `/coms-machines`, `/pi-service`, `/pi-config-settings` |
| **GitHub autocomplete** | Type `#` in the editor to get issue/PR suggestions from the current repo — lazy-loaded, 5min cache |
| **Command arg completions** | Tab-complete arguments for slash commands — branches for `/review-local`, PR numbers for `/pr-review`, and more |
| **Discord bot** | Control pi sessions from a dedicated Discord server (`DISCORD_GUILD_ID` required) with automatic private per-session channels, live pinned status-only Session Header Card embeds, `⏳`→`✅`/`❌` status reactions & `🛑` abort, color-coded embeds with `<t:UNIX:R>` timestamps, `#ask-user` prompt mirroring with configurable TUI-first forwarding delay (`discord_ask_delay_minutes`, default `1`m) and native Modals, `#pr-ready` Status Page merge-ready PR alerts, lazy per-turn Work Threads with redacted tool outputs (`✅`/`❌` fenced blocks + `.txt`/`.diff` attachments for large outputs), condensed thinking blocks buffered until the first tool call (strictly Work-Thread-only, never main channel), and drain-safe auto-archive, nested subagent threads, outbound `.md`/`.diff`/`.txt` attachments for long responses, Discord Mobile voice message STT (`DISCORD_VOICE_STT_*`), `/steer`/`/followup`/`/undo`/`/redo`/`/new-session`/`/model`/`/thinking`/`/tasks` (interactive `[you]` completion Modal, create, delete)/`/worktrees` (list, prune, confirmed guarded remove)/`/usage` (tokens & cost Embed)/`/afk`/`/coms`/`/memory`/`/mcp`/`/settings`/`/cleanup`, PiDash `/api/discord`, and collapsible UI status |

### Agents (32)

| Category | Agents |
| --- | --- |
| Languages | python-expert, go-expert, ts-expert, java-expert, bash-expert |
| Infrastructure | docker-expert, kubernetes-expert, jenkins-expert |
| Dev workflow | conflict-resolver, test-runner, test-automator, e2e-test-planner, e2e-test-executor, debugger |
| Documentation | technical-documentation-writer, api-documenter, docs-fetcher |
| Code review | code-reviewer-quality, code-reviewer-guidelines, code-reviewer-security, code-reviewer-docs, code-reviewer-spec |
| Issue review | issue-reviewer-spec, issue-reviewer-feasibility, issue-reviewer-scope |
| Security | security-auditor |
| Workflow | scout, planner, reviewer |

The orchestrator runs `git` and `gh` itself; no other agent can commit or push. Code adds the
sign-off (`dco`), `commit_trailer` and `comment_signature`, and checks protected branches,
worktrees and the review loop. The orchestrator cannot resolve a conflict: enforcement blocks it
from staging a side of one. When a merge, rebase or cherry-pick stops with unresolved
files, delegate to `conflict-resolver`, which resolves them and hands the staged result back
to commit.

### Prompt Templates

| Prompt | Description |
| --- | --- |
| `/implement <task>` | scout → planner → implement |
| `/scout-and-plan <task>` | scout → planner |
| `/implement-and-review <task>` | implement → 5 reviewers → fix |
| `/pr-review [number\|url]` | Fetch PR diff, check past review comments, review with guidelines, post and track comments |
| `/issue-review` | Review a GitHub issue spec and fix it |
| `/release [flags]` | Create GitHub release with changelog and version bumping (`--auto` auto-decides versions without approval); supports optional repo-local `.pi/prompts/pre-release.md` and `.pi/prompts/post-release.md` lifecycle hooks |
| `/review-local [branch]` | Review local uncommitted or branch changes |
| `/qodo-review [--autofix] [--fast\|--deep] [--ticket <url>] [path ...]` | Review local changes with Qodo, attach session context, and optionally autofix (max 3 cycles) |
| `/review-handler [url] [--autorabbit] [--autoqodo] [--no-wait-rate-limit]` | Process PR review comments, fix approved items |
| `/retro [pr-number]` | Run a read-only post-merge PR retrospective using the `$0` telemetry collector and 7 structured categories (writes `.pi/data/retros/pr-<N>.md`) |
| `/report [issue summary]` | Collect a redacted runtime snapshot & recent session `warn`/`error` logs (`scripts/diagnostic-report-collect.mjs`), check docs/config and duplicate GitHub issues, and ask via `ask_user` before filing (paired with bundled `bug-report` skill) |
| `/domain-model [focus area]` | Scan codebase and build/update a CONTEXT.md domain glossary for consistent AI vocabulary |
| `/refine-review <url>` | Refine and improve existing PR review comments |
| `/coderabbit-rate-limit [number\|url]` | Handle CodeRabbit rate limiting on PRs |
| `/create-coms-feature-manager` | Generate a coms feature-manager prompt customized for the current project (source template: `templates/coms-feature-manager-prompt.md`) |
| `/create-commit <message>` | Commit and push the current change set (stage exact files, commit, push, report sha) |
| `/query-db <command>` | Query the review comments database |
| `/remember <what>` | Save a memory for future sessions |
| `/afk [--local] [instructions]` | Signal AFK mode — bare `/afk` sets presence-only global AFK across open sessions via `~/.pi/afk.json` (skip `ask_user`, fail closed on approvals, presence-only — does not change project rules or permissions); `/afk <instructions>` keeps extra instructions strictly scoped to the originating session; `/afk --local [instructions]` isolates AFK to the current session only (`AFK (local)`). Any real message in any interactive session clears global AFK and any session-only `/afk` instructions while leaving `--local` sessions active until messaged directly |
| `/cron` | Zero-arg fullscreen cron TUI overlay (`n` add, `e` edit, `x` delete, `p` pause/resume, `t` toggle persist/session, `f` scope `all`/`session`/`persist`, `Space` multi-select, `Enter` detail; shows `quiet` badge and `noop`/`error` last run outcomes; plain-text fallback when headless). Persistent delivery is local at-least-once with OS `flock` locking on `.pi/cron/crons.json`. LLMs manage crons via `cron_manage` (supports `quiet_on_noop` to suppress follow-up turns on `[NOOP]` checks) |
| `/async` | Zero-arg async agent dashboard — `1` list / `2` activity log (`f` filter, `/` search, `Space` follow), `r` revive stopped/completed/failed jobs, `Space` multi-select + `x` kill, `X` kill all, `Enter` live output; plain-text fallback when headless |
| `/tasks` | Zero-arg fullscreen tasks TUI overlay — `Space` multi-select for `s` start, `d` done, `x` delete, plus `n` add, `e` edit, `f` mine/all, `Enter` detail (plain-text fallback when headless/browser) |
| `/adopt-skill` | Zero-arg TUI overlay listing all adoptable skills (`maintained` vs `unmarked`) with `Space` multi-select + `a`/`Enter` batch adopt |
| `/pi-config-settings` | Zero-arg interactive TUI settings editor — scrollable left category sidebar, cross-category search, strict Project/Global scope isolation (`Tab`), smart pickers for providers/models, and immediate save |
| `/status` | Unified session snapshot — async agents, cron tasks, git branch, worktree summary, context usage |
| `/background` | Move the running command or agents to the background (also `Ctrl+B`, setting `background_key`); the result arrives as a message |
| `/qa` | Zero-arg fullscreen human Q&A reader overlay backed by Pi's native `SessionManager.getTree()` (also bound to `alt+q` via `qa_overlay_shortcut`) — browse real human Q&A pairs newest-first with Pi `/tree` labels, `b` active/all-branches toggle, `/` live filter, `Enter` scrollable reader, `g` jump in tree via `ctx.navigateTree()`, 1-key quote into the editor (`r` whole answer, `1`–`9` Markdown heading, numbered item or later reply), replies of later background turns below the answer, plus a 1-line dim buried-answer hint when background turns push the latest answer off-screen; plain-text fallback when headless |
| `/worktree` | Zero-arg interactive worktree TUI overlay (list + detail with HEAD, `git status --short`, active COMS peer, `c` copy path, `Space` multi-select guarded `d`/`x` remove with `Cancel` / `Force remove` confirmation for dirty worktrees, `p` prune, `r` refresh; plain-text fallback when headless). The status line says `in worktree` inside a linked worktree, and `N worktrees` when linked worktrees exist |
| `/pi-service` | Keep the hub, PiDash, PiDiff, and the Status Page running without an open Pi (`on`, `off`, `env`, `status`; off by default) |
| `/nvim-changed-files` | Send git changed files to nvim's quickfix list (only inside nvim) |
| `/pidiff start\|stop\|restart\|status` | Manage the pidiff diff viewer server (per-project) |
| `/statuspage [start\|stop\|restart\|status]` | Manage the built-in loopback Status Page daemon and open the repo status URL |
| `/coms` | Zero-arg P2P coms peers TUI overlay (`1`/`2` list and activity log with `f` filter / `/` search / `Space` follow, `r` revive stopped supervised peers, `f` toggle this project/all projects, `q` local inbound queue with `Space` multi-select `x` kill, `Space` multi-select `m` message/`r` revive/`x` kill, `X` kill all, `Enter` drilldown; plain-text fallback when headless). Toggle pool widget with `alt+c` (or `alt+w` for both tasks & coms widgets) |
| `/coms-machines` | Manage the global `remote_machines` pool (100% Rex-only and 100% Podman-only — remote hosts require only `rex server` + `podman`, zero host Node/Pi/Git/npm deps: auto-import remote-only Rex hosts as disabled on open, `R` import from Rex, list, add & auto-configure remote host with fail-closed Rex duplicate-on-add guard, edit in place, sync config, build/sync Podman image, view reusable `pi_ws_hub_token`, probe Rex both-ends/Podman/hub connectivity, enable/disable, rotate & sync, remove) |
| `/reload-peers [name\|all] [--self]` | Explicitly reload connected COMS peers (or interactive sessions with `--sessions`), and/or the current session with `--self` (alone or alongside targeted peers; caller excluded by default), via `pi-ws-server` (`session.reload` RPC, queues until idle unless `--force`) |

### Inter-Agent Communication (coms)

P2P local agent communication (direct Unix sockets, no server needed). Interactive TUI sessions auto-register by default
(`coms_auto_start: true`, override with `PI_COMS_AUTO_START=0`); you can also activate via `coms_start` or `pi --coms`
and inspect or manage peers and the inbound queue via zero-arg `/coms`:

**Tools available once activated:**

| Tool | Description |
| --- | --- |
| `*_list` | List peer agents with names, models, context usage, queue depth, busy state |
| `*_send` | Send a prompt to a peer agent (supports `steer`, `priority`) |
| `*_broadcast` | Send one prompt to multiple peers at once (`*` = whole project) |
| `*_history` | Query past coms traffic (peer, direction, time, status filters) |
| `*_get` | Non-blocking poll for a response (surfaces peer progress notes) |
| `*_await` | Block until response arrives |
| `coms_queue_inspect` | Preview owned queued P2P messages before recovery |
| `coms_queue_clear` | Irreversibly clear only an inspect preview |
| `coms_local_queue` | List or kill messages in THIS session's own inbound coms queue (TUI: `/coms` → `q`) |
| `coms_start` / `coms_stop` | Start or stop coms for THIS session from a tool call — no slash command, no new process |
| `coms_peer_spawn` | Start a peer: a supervised `pi --coms` process with optional registry-validated `model` (`provider/model-id` or bare `model-id` via `list_models`, zero `settings.json` mutation, preserved on `/coms` revive; local sandbox runtime controlled exclusively by global `coms_peer_sandbox`: `"off"` native or `"podman"` rootless container; combines local `coms_max_concurrent_peers` + enabled remote `maxPeers` with mechanical `coms_peer_placement_preference` `"local" \| "remote"` spillover) and optional explicit `machine` (`"local"` or alias from global `remote_machines` to pin placement; remote peers spawn strictly via **Rex server + Podman** — 100% Rex-only & Podman-only, remote hosts require only `rex server` + `podman`, zero host Node/Pi/Git/npm deps) with platform-safe config sync, HTTPS clone, per-machine cap, and configurable hub-disconnect lease (`remote_peer_hub_lease_seconds`, default `0` = survive hub-host sleep/reboot) |
| `coms_peers` | List peers with live state — this session's project by default, `project: "*"` for the machine |
| `coms_peer_kill` | Stop a peer by `name` (+`project` when ambiguous) or `all: true` — supervised peers only |
| `coms_peer_reload` | Explicitly reload one peer (`name`), all connected peers (`all: true`), interactive sessions (`include_sessions: true`), or this session (`self: true`, alone or alongside targeted peers; excludes caller by default) via `pi-ws-server` (`session.reload` RPC; queues until idle unless `force: true`) |

Peers as processes (`/coms`, `coms_peers`, `coms_peer_kill`):

- `scripts/coms-peer-supervisor.mjs` starts a peer as its own `pi` process with its own session,
  holds its stdin, records pids in `~/.pi/coms/peers/<name>@<project>.json` and lives as long as the
  peer. A peer has **no lifetime of its own** — kill it, or it stays.
- `/coms` opens the fullscreen overlay (like `/async`) scoped to THIS project by default (`1`/`2` toggles
  a list and a live activity log, `r` revives recently stopped supervised peers with saved session resume,
  `f` toggles all projects, `q` opens the local inbound queue, `Space` multi-selects for `m` message /
  `r` revive / `x` kill, `X` kills all, `Enter` drills into peer workload), or plain text when headless.
- Only peers a supervisor started are killable; your own session and other human sessions never are.

Messaging semantics (#924):

- **Steer** (`coms_send steer: true`) injects a message into a busy peer's
  in-flight turn — course correction only, ack-only, capped at 5 per turn.
- **Priority** (`priority: true`) jumps the receiver's queued backlog; it never
  interrupts an in-flight turn.
- **Broadcast** (`coms_broadcast`) fans one prompt out to several peers with a
  per-peer ✓/✗ report; partial failures are reported, never swallowed.
- **Busy/progress** — peers show `busy` while processing; a peer working on
  your message sends ~60s progress signals that annotate your pending reply.
- **History** — every prompt, steer, and reply (both directions) is recorded
  in `~/.pi/coms/history.jsonl` (fail-soft, size-rotated) and queryable via
  `coms_history`; defaults to this session's traffic, `all_sessions: true`
  shows the whole machine's trail.
- **User messages** — `m` on the focused or Space-selected peers in `/coms`
  in `/coms list`) delivers with `origin: "user"`, so the receiver reads it as a
  human's words. Only the command layer can set that: `coms_send`/`coms_broadcast`
  always send `origin: "peer"` and their schemas have no `origin` field, so
  tool input cannot claim human authority. The header marker `(from the USER)` and
  history's `(USER)` are display only and unauthenticated — any process that can
  write to the peer's socket can assert `origin: "user"`; verifying authorship
  would need signed identities, which coms does not have. A failed delivery is
  notified instead of dropped.

Queue recovery is explicit. Run `coms_queue_inspect` first and review its
body-free preview. Then pass its `preview_id` to `coms_queue_clear`.
Reconnects and timeouts never clear queues. This recovers the local P2P coms
queue. Pi RPC hosts may separately offer `clear_queue` for their steering and
follow-up queue. It is a distinct queue and must also be previewed and cleared
explicitly. RPC preview tokens expire after five minutes, retain at most 20
entries per provider, and require a host-side atomic snapshot comparison before
clearing.

Forked from [disler/pi-vs-claude-code](https://github.com/disler/pi-vs-claude-code) coms extensions. We own these files — FIFO message queue, structured task delegation via coms protocol.

## Installation

### Interactive Installer (Recommended)

Run the interactive installer directly with `uv` (downloads the script only; packages still come from npm/PyPI). On Linux and
macOS, it auto-installs missing `uv` (`https://astral.sh/uv/install.sh`) and `pi` (`https://pi.dev/install.sh`, which pins
dependencies, enables `pi update`, and can install Node.js 22.19+ when needed) over HTTPS to a `0o700` temp file:

```bash
uv run https://raw.githubusercontent.com/myk-org/pi-config/main/scripts/install.py
```

From a local checkout:

```bash
uv run scripts/install.py         # interactive
uv run scripts/install.py --all   # non-interactive (CI)
```

In one step, the installer registers `npm:pi-orchestrator-config` and verifies `settings.json["packages"]`, configures global
git excludes, and offers the optional tools below:

- **Pi Packages.** `pi-config`, `pi-vertex-claude`, `pi-web-access`.
- **Python Tools.** `prek`.
- **npm Packages.** `agent-browser`, `trail-code` (`@trailhq/trail-code`).
- **Browser Automation.** `agent-browser` Chromium (`agent-browser install --with-deps`).
- **Environment Setup.** Gitignore configuration.
- **Workflow CLI Tools.** Optional `qodo` (SHA-256 verified official installer into `~/.qodo/bin`), `rtk` (SHA-256 verified release tarball
  into `~/.local/bin`, `RTK_TELEMETRY_DISABLED=1`), `gh` (skipped when already installed; manual hint when no package manager is
  available), `rex` (Rex server and CLI for remote peers), and `podman` (rootless container engine for isolated peer sandboxes,
  selectable interactively and included in `--all` on Linux via `dnf`/`apt-get` when running as root or with passwordless `sudo`).

In `--all` mode, the installer skips interactive prompts and `questionary`. If soft prerequisites (`git`, `node`, `uv`)
are missing, it prints a warning and continues with limited features.

### Manual / Pi-package-only install

Install `pi` with the official standalone installer. It pins dependencies, enables `pi update`, and can install Node.js 22.19+ when needed:

```bash
curl -fsSL https://pi.dev/install.sh | sh
```

Install from npm with no git clone of this repo (`myk-pi-tools` runs on demand via `uvx myk-pi-tools@latest`):

```bash
pi install npm:pi-orchestrator-config
pi install npm:@myk-org/pi-vertex-claude   # optional Vertex Claude models
pi install npm:pi-web-access               # optional web search/fetch
```

If you want LSP diagnostics, install a dedicated community Pi package (such as `pi-lens`) from [pi.dev/packages](https://pi.dev/packages) via `pi install`.

Need container isolation for parallel worker peers? Enable opt-in rootless Podman sandboxes for supervised COMS peers
(`coms_peer_sandbox: "podman"`, built from `Containerfile.peer`) — see
[Sandboxed Execution (Podman COMS Peers)](#sandboxed-execution-podman-coms-peers).

## Updating

```bash
pi update --extensions             # Pi and installed packages
```

After updating, run `/reload` in pi or restart pi to pick up changes.

### Custom update command

`pi update` installs a new release with a global npm install. When a wrapper or another
package manager provides pi — mise, pnpm, nix — point it at that manager's command instead:

```bash
export PI_SELF_UPDATE_COMMAND="mise use -g npm:{packageName}@{version}"
```

`pi update` runs the command only when pi.dev reports a newer release, replacing
`{packageName}`, `{version}`, and `{installSpec}` (`{packageName}@{version}`) with that
release. The value is split on spaces; for an argument that contains spaces, set the global
`selfUpdateCommand` setting in `~/.pi/agent/settings.json` as an argv array such as
`["nix", "profile", "upgrade", "pi"]`. It can only be set in the agent-directory settings,
and `PI_SELF_UPDATE_COMMAND` takes precedence over it.

## Usage

### Automatic delegation

Just describe your task — the orchestrator routes to the right specialist:

```text
Add retry logic to the HTTP client in src/api.py
```

### Workflow prompts

```text
/implement add Redis caching to the session store
/scout-and-plan refactor auth to support OAuth
/implement-and-review add input validation to API endpoints
```

### Slash commands

```text
/pr-review 42
/release --dry-run
/release --auto
/review-local main
/query-db stats
```

### Direct subagent usage

```text
Use python-expert to fix the type errors in src/models.py
Run scout and planner in a chain to analyze the auth module
```

**Run agent with specific model:**

```bash
# Discover available models
list_models(provider="my-provider")

# Run agent with explicit model
subagent(agent="python-expert", task="...", model="my-provider/model-id")

# Parallel tasks with per-task models
subagent(tasks=[{agent: "python-expert", task: "...", model: "my-provider/model-id", cwd: "..."}])
```

### OpenAI-compatible model discovery

Set `discoverModels: true` on a static `openai-completions` provider in `models.json` to load
its `/v1/models` catalog at interactive session start. Discovery never writes `models.json`. It
augments the configured provider in Pi's runtime registry, so Pi's ordinary `/model` picker
displays each result under the exact configured provider key, for example
`chatgpt-image-latest [litellm]`. The selected model keeps that same provider key and streams
through the configured provider. Existing static models remain available. Only exact duplicate
returned IDs are deduplicated.

After discovery and runtime registration both succeed, Pi appends a durable transcript entry such
as `Providers: litellm (242)`. The key and count come from that session's configured provider and
discovery response. Failed discovery or registration appends no entry, so a prior session's count
is never presented as current.

Each returned string ID remains selectable, including opaque, blank, and whitespace-preserved IDs.
Discovery materializes a complete Pi `Model` object for every result. It uses source metadata for
`name`, `reasoning`, `input`, `cost`, `contextWindow`, and `maxTokens` when the response provides
it. Missing or invalid metadata uses Pi's static-model compatibility defaults: `reasoning: false`,
zero costs, `contextWindow: 128000`, and `maxTokens: 16384`. Unknown input declares
`['text', 'image']` so Pi can safely inspect `model.input`. That declaration only satisfies Pi's
model contract. It does not filter discovery results or claim that the endpoint accepts image input.

## Code Review Loop

`review_loop_enforcement` controls automatic review-agent dispatch and commit enforcement.

- `true` automatically dispatches 6 agents in parallel (5 reviewers + `test-runner`) after code changes and requires a clean review before commits.
- `false` disables automatic review-agent and test-agent dispatch. Manual reviews and test runs are optional. No review state, cycle, or result is required before commit.

When `review_loop_enforcement` is enabled, the loop stops once all reviewers approve with 0 findings and tests pass
(`tests_passed: true` in `review_status` / `<worktree-root>/.pi/data/state.db`). `tests_passed` is set only by a detected
successful test command; completion of async `test-runner` or `test-automator` agents does not set it.
OR after `review_loop_max_cycles` total cycles (default `3`,
valid integers `1`-`10`; env: digit string `"1"`-`"10"` only (after trim)) — whichever comes first. Each cycle
always completes fix/explain (5a) before the cap check; the cap only blocks re-dispatch
(step 2 / all 6 agents, including test-runner), not responding to findings.
At cap, report **Not fixed** (explained why not → outstanding) vs **Fixed**
(verification blocked by the cap — cannot re-dispatch to confirm clean). Invalid values (including non-digit
forms like `"10.0"` / `"1e1"`) fall through to the next resolution layer / default `3`. Disable the review loop via
`review_loop_enforcement: false`, not via max_cycles. Commit blocking is code-enforced via `isCommitAllowed`:
allows commit when `isReviewClean` (`status: clean` + `tests_passed: true`, or `status: none`), or when max cycles are exhausted
(`status` is `has_findings` or `clean`, no pending reviewers, `cycle >= review_loop_max_cycles` — no `tests_passed` requirement).
Review enforcement and dirty tracking are automatically skipped on `chore/bump-version-<version>` branches (e.g. `chore/bump-version-4.2.1-1234567890`, used by the release workflow).

Staged mode (`--autorabbit`/`--autoqodo` in `/review-handler`) shares one total `review_loop_max_cycles` budget
across both its Spec Compliance and Code Quality stages — not a separate cap per stage.

Use `/review-status` to inspect the current review loop state. Pass a worktree path to check a specific worktree (e.g., `/review-status .worktrees/issue-42`).

## Customization

### Project Settings

Copy the example file to your project and customize:

```bash
cp pi-config-settings.example.json .pi/pi-config-settings.json
```

`pi-config-settings.json` is the only settings filename read, project and global.
See [`pi-config-settings.example.json`](pi-config-settings.example.json) for all available settings with descriptions.

Resolution order: project file → env var → global `~/.pi/pi-config-settings.json` → default (`global_only` keys skip project and resolve env var → global → default).
Interactive top-level startup seeds missing `settings-keys.json` defaults into `~/.pi/pi-config-settings.json` without modifying existing values.

See `docs/configuration.md` for the full settings table.

#### Reviewer Environment Variables

These are set automatically by the orchestrator when spawning reviewer agents:

| Variable                | Description                                                                                                                                                                              |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PI_REVIEW_BASE_BRANCH` | Base branch for diff comparison (auto-detected from PR or falls back to main)                                                                                                            |
| `PI_HAS_PR`             | `true` if a PR exists for the current branch, `false` for pre-push reviews. When `false`, reviewers skip the PR and earlier findings, and `code-reviewer-spec` checks only the issue     |

#### Per-Project Resource Management

Use `pi config -l` to manage which resources (reviewers, skills, prompt templates) are enabled per-project:

```bash
pi config -l          # Open project-local resource config
```

Press **Tab** to switch between global and project-local views. This lets you disable specific reviewers or skills for a project without editing JSON files.

### Override agents

Place a `.md` file with the same `name` frontmatter in `~/.pi/agent/agents/` (user) or `.pi/agents/` (project) to override a bundled agent.

Priority: project > user > package (bundled).

### Custom Rules

The orchestrator loads rules from three directories (later layers override same-filename entries):

| Layer   | Path                   | Scope                      | Number range |
| ------- | ---------------------- | -------------------------- | ------------ |
| Package | `<pi-config>/rules/`   | All users, all projects    | `00-69`      |
| User    | `~/.pi/agent/rules/`   | All projects for this user | `70-89`      |
| Project | `<project>/.pi/rules/` | Current project only       | `90-99`      |

To add a custom rule, create a `.md` file in the appropriate directory:

```bash
# User-level rule (applies to all projects)
mkdir -p ~/.pi/agent/rules
cat > ~/.pi/agent/rules/75-my-rule.md << 'EOF'
# My Rule

Your orchestrator instructions here.
EOF

# Project-level rule (applies to current project only)
mkdir -p .pi/rules
cat > .pi/rules/90-project-rule.md << 'EOF'
# Project Rule

Project-specific instructions.
EOF
```

Rules auto-load alphabetically. Same-filename entries are overridden (project > user > package). Missing directories are silently skipped.

#### Conditional assembly

Rules support settings/feature conditionals at prompt assembly (`assembleRuleText` in
`rule-placeholders.ts`). Full syntax, truthiness, and assembly order:
**[docs/rules-and-layers.md](docs/rules-and-layers.md)** (Rules assembly).

Markers: `{{IF:key}}…{{/IF}}`, `{{IFNOT:key}}…{{/IFNOT}}`, comparisons
`{{IF:key==value}}` / `{{IF:key!=value}}`. Whole-file frontmatter: `requires_setting`,
`requires`, `enabled`, `alwaysApply`, `globs`, `tools`, and `keywords` (path/tool/keyword-scoped lazy rules
injected once per session without mutating the cached base system prompt prefix).
Conditionals run **per file** (no cross-file matching), then always-apply bodies are
joined, then placeholders like `{{REVIEW_LOOP_MAX_CYCLES}}` are substituted.

### Add project agents

Create `.pi/agents/my-agent.md` in your project with frontmatter:

```markdown
---
name: my-agent
description: What this agent does
tools: read, write, edit, bash
---

Agent system prompt here.
```

Project agents included by default (`agentScope` defaults to `"both"`).

### Trail-code code map (on by default)

Trail-code is the local code map behind the `trail_*` tools. It is **on by
default** whenever the `trail` binary is on `PATH` — no setting required. In a
trusted git worktree, pi indexes the project and gives main agents and
subagents a queryable map, so one `trail_*` query replaces a series of blind
`grep` calls. It never blocks a read or a search.

Install or upgrade the CLI:

```bash
DO_NOT_TRACK=1 npm install -g @trailhq/trail-code@latest
uv run scripts/install.py   # audited install used by the container
```

The installer downloads `@trailhq/trail-code@latest` with scripts disabled into a
dedicated npm prefix, audits that isolated dependency tree for lifecycle scripts,
and strictly rebuilds it with only those packages approved. The completed prefix
is published under the global npm prefix and its `trail` binary linked globally,
so unrelated global packages are never evaluated. It verifies `trail --version`;
`DO_NOT_TRACK=1` disables Trail telemetry. Requirements: Node.js 22+, npm 10+
(strict `--allow-scripts` on npm 12+; audited `--ignore-scripts` + scoped
`npm rebuild` on npm 10–11), and the node-gyp prerequisites (Python 3, `make`,
G++). If the binary is missing
or the install fails, pi continues without the map and the `trail_*` tools are
simply absent.

**Kill switch.** `trail_enable` (env `PI_TRAIL_ENABLE`) defaults to `true`. Set it
to `false` in `.pi/pi-config-settings.json`, or globally in
`~/.pi/pi-config-settings.json`, to keep the integration fully inactive:

```json
{
  "trail_enable": false
}
```

**Where the map lives.** Upstream owns the path: `./graft/` on older repos and
`.trail/cache/` once a repo is on trail (upstream renames a legacy map itself).
Both are regenerable and gitignored, and pi reads whichever is present. Never
commit them.

**Worktrees.** The map is resolved from the worktree root, and enablement is
inherited from the main checkout when the worktree has no `.pi` settings file
(`.pi/` is gitignored, so a fresh worktree would otherwise look disabled). A
fresh worktree seeds its own cache from the main checkout on the first query — a
copy plus branch-diff repair, never a cold rebuild — and never writes to the main
checkout's map. Expect roughly 48 MB per worktree in this repo.

**Layers.** This is not memory. Pi memory (`.pi/memory/`, dreaming, enforced
entries) is what pi carries between sessions. Trail's own layer —
`.trail/learnings/`, `trail note`, the pre-ship `trail check` — is upstream's and
**we do not use it**. We only read the code map.

### Cache Miss Notices

Enable `showCacheMissNotices` in pi settings to see transcript notices on significant prompt-cache misses — useful for investigating unexpected token costs:

```bash
pi config              # Toggle showCacheMissNotices in settings UI
```

Defaults to `false`. Enable when debugging cost spikes from cache invalidation.

## Sandboxed Execution (Podman COMS Peers)

Supervised COMS peers run as native host processes by default (`coms_peer_sandbox: "off"`). For container isolation,
enable opt-in rootless Podman sandboxes by setting `coms_peer_sandbox: "podman"` in global settings
(`PI_COMS_PEER_SANDBOX=podman`). Peer sandboxing is controlled exclusively by the user's global setting and cannot be
overridden by `coms_peer_spawn`.

- Uses a 3-layer cached Fedora image (`Containerfile.peer`, `scripts/podman-peer-image.mjs`, `scripts/podman-peer-entrypoint.sh`) with per-container workspace clones under `~/.pi/sandboxes/<container>`.
- Connects directly to host PiDash and PiDiff via `host.containers.internal` and opens interactive shells with `podman exec -it <container> bash`.
- See [Inter-Agent Communication](docs/inter-agent-communication.md) and [Configuration](docs/configuration.md) for
  resource limits (`coms_peer_sandbox_cpus`, `coms_peer_sandbox_memory`, `coms_peer_sandbox_pids_limit`,
  `coms_max_concurrent_peers`, `coms_peer_sandbox_base_image`) and teardown details.

**Extension ops logs:** Extensions and dreaming write structured logs to `~/.pi/logs/` (not the chat UI). Fallback: `.pi/tmp/pi-logs/` or `~/.pi/tmp/pi-logs/`.

## Features & Tooling

### Project memory

The memory system stores per-repo lessons and patterns in `.pi/memory/topics/` as markdown
files organized by category (lessons, preferences, patterns, decisions, completions, mistakes).

- **Pinned** — user-requested memories (via `/remember`), never auto-removed
- **Learned** — auto-extracted by dreaming, can be reorganized/removed

**Code-enforced memories and trigger warnings** — a memory with a `trigger`
(`bash_contains`, `bash_regex`, `tool_name`, `file_modified`) and an `action`
(`block`, `warn`, `run_after <command>`) is enforced by runtime hooks; the LLM
cannot ignore it. When you store one, the write response may carry a warning:

- `tool_name <shell-command>` (curl, npm, python, …) — names a shell command,
  not a pi tool: commands run inside `bash`, so the trigger never fires. Use a
  `bash_contains` pattern for the specific command instead.
- `tool_name bash` — fires on EVERY bash call; usually over-broad. Prefer a
  `bash_contains` pattern targeting the specific command.
- A trigger without an action — never fires at all; add `block`, `warn`, or
  `run_after <command>` for enforcement to load it.

**Conflict gate, secret rejection & quote provenance** — memory writes reject
raw credentials, API keys, tokens, URL passwords, and payment card numbers
without echoing the secret value, verify optional `supportQuote` provenance
against recent real user messages (warning when saving after untrusted tool
outputs without user-message support), and refuse entries that contradict an
existing rule with an ask-first message instead of storing silently. Complementary
rules coexist: different targets (`deploy production` vs `deploy staging`),
restatements, coordinated or multi-sentence rules, and quoted examples are not
conflicts. A genuine same-action polarity flip (`never X` vs `always X`, in any
wording) rejects and asks which rule is correct; a confirmed rule change
re-supplies the write with `overrideConflicts: true` and supersedes the old
entry. Pinned entries are never auto-superseded — the user edits them directly.

Keep `.pi/` (including `.pi/memory/`), `.worktrees/`, `.cursor/agents/`,
`.claude/agents/`, and `.gemini/agents/` out of git via your global gitignore
(`scripts/install.py` can configure this for you):

```bash
echo '.pi/memory/' >> ~/.gitignore-global
git config --global core.excludesFile ~/.gitignore-global
```

### Pidash — live web dashboard

Pidash is a web-based dashboard that runs alongside the TUI, accessible from any browser including mobile phones.

**How it works:**

- A daemon (`pidash-server.ts`) runs on port `19190` and aggregates all pi sessions
- Each interactive pi session's extension (`pidash.ts`) connects to the daemon and forwards events
- Oneshot (`pi -p` / `--print` / `--mode json`) skips pidash register, so no session connects
- The React web UI shows live conversations, tool calls, and session status

**Features:**

- Multi-session dashboard with browser tab title sync (`[!]` prefix when waiting for input), inline waiting-for-input highlights and collapsed-group attention badges,
  and a sidebar with **Pinned**, then sessions by state (Needs you, Working, Idle) or by project folder (strictly
  **Project → Session → nested async agents & nested peers → peer's nested async agents**,
  with parent-absent peers grouped under their project), and collapsible **Archived** (auto-unarchives on send)
- Overview page: all sessions by state, answers to waiting questions in place, decision model, skills, Discord and hub status
- Live conversation streaming (user, assistant, tool, thinking), with the thinking and tool calls of a turn grouped as steps
- Send messages from browser to pi
- Model and thinking level switching from browser
- Extension commands (`/release`, `/remember`, `/status`, etc.) work from browser
- Header with context and plan limit meters, message search and panel tabs; model, thinking level and context in the message box; git status, crons, agents, tokens and cost under it
- TUI status line: clickable `pi-diff` / `pi-dash` labels and a link to the open PR (`PR #N`)
- Per-project diff viewer (pidiff) — opens in browser via clickable `pi-diff` status-line link, powered by `@pierre/diffs` + `@pierre/trees`, with review comments
- Collapsible thinking and tool blocks with one-click **Copy** output button on bash/shell tool cards
- ask_user tool bridging (answer from browser or TUI, with `1`–`9` keyboard option selection and multi-line custom answers)
- **Full TUI parity (#968)** — every interactive prompt and surface is answerable/operable from either TUI or browser, first answer wins:
  - Dangerous-command approvals, commit-trailer selection, and project-agent confirmations render in both surfaces
  - `/tasks` itself is a zero-arg terminal-only overlay: list/view with `[you]`/`[llm]` assignee tags,
    `Space` multi-select (`s` start, `d` done, `x` delete), `n` add, `e` edit the focused subject, and `f` all/mine.
    `n` asks for `you` or `llm` after the subject. Manual completion records the actual user;
    completing a user-assigned task sends one follow-up notice after the agent finishes its run.
    TaskGet and task details show completion attribution and notes; reopening clears both.
    Single-row `d` on a user task prompts for an optional note; bulk `d` completes without a note prompt
  - A browser-sent `/tasks` answers with the same rows as plain text; the overlay is never opened in a browser
  - Tasks panel (view/create/start/complete/delete/clear) driven through the live TaskStore with live updates.
    Manual completion uses the same actor attribution and user-task follow-up notice without a note prompt;
    use the terminal overlay to attach a note. Repeated completion does not resend the notice, even if submission failed
  - Coms peer list (busy state, queue depth, context %, own-workload counts) + send message to a peer (same delivery path as `coms_send`)
  - New-session creation (name + initial model) and `/compact` from the browser
  - Memory status (usage, topics, situation report)
  - MCP server management (list/login/logout)
  - Full settings page — scrollable left category sidebar, cross-category search, Copy value button,
    strict project + global scopes, typed editors, written through the live settings module (same semantics as `/pi-config-settings`)
- Mobile responsive
- Event buffering for message replay on refresh
- Browser push notifications for background events (configurable per event type)
- Async agent live streaming (real-time tool calls and output inline in chat)
- Session activity state distinguishes working, waiting for input, and idle. Prompt wait is not counted or styled as active work; streaming and queued browser prompts remain separate.
- `[HH:MM]` timestamps on all messages

**Access:**

```bash
# Automatically starts with pi — open in browser:
http://localhost:19190

# From other devices of a network you trust, with pi_ws_bind set (see "Only on a network you trust" in docs/daemon-and-websockets.md):
http://<your-ip>:19190

# Turn it off until /pidash start:
/pidash stop
```

Oneshot (`pi -p` / `--print` / `--mode json`) skips register of pidash, pidiff,
pitasks, and coms so those daemons/watchers do not start. `--mode rpc` is long-lived and is not skipped.

**Management:**

```bash
/pidash status    # Check server status
/pidash stop      # Stop the daemon
/pidash start     # Start the daemon
/pidash restart   # Restart the daemon
```

**Building the UI (first run only — auto-built):**

```bash
cd extensions/pidash/pidash-ui
npm install && npm run build
```

> **Note:** Session switching (`/resume`) and new sessions (`/new`) from the browser are not yet supported due to a pi API limitation. Use the TUI for these operations.

### Pidiff — diff viewer

Pidiff shows branch diffs of all your sessions in the browser, with inline review comments.

**How it works:**

- One server (`pidiff-server.ts`) for all projects, on the machine of the hub. The first interactive Pi starts it, or [`/pi-service`](docs/daemon-and-websockets.md#keep-the-servers-running-without-pi)
- It gets the diffs from the sessions through the hub, so sessions on other machines and in Podman peers work too
- The `pi-diff` link opens your session; the list in the sidebar switches between projects
- Everyone who can open the page can read the diffs of all projects and send review comments to their sessions. It listens only on this machine unless you change `pi_ws_bind`

**Features:**

- Branch diff and commit comparison
- One sidebar with the session list, the changed files with search, and your pending comments
- Light and dark, and a layout for phones
- **View** menu: code theme, font size, changed words, hidden lines, change marks, backgrounds, wrapping, line numbers
- **Copy** on every file: its changes as a patch
- Header **Refresh** (and the stale-file banner) updates the current diff in place — the file tree and panes stay mounted; only the button spins
- Refresh is disabled while pidiff is disconnected
- Inline review comments on specific lines
- Publish review comments back to the pi session
- Accessible via clickable `pi-diff` label in the status line (and from pidash)

**Access:**

```bash
# Open in browser (or click `pi-diff` in the status line):
http://localhost:19290

# Turn it off until /pidiff start:
/pidiff stop
```

**Management:**

```bash
/pidiff status    # Check server status
/pidiff stop      # Stop the server for all sessions
/pidiff start     # Start the server
/pidiff restart   # Restart the server
```

### Tools & Dependencies

| Tool | Purpose |
| --- | --- |
| `pi` | Coding agent |
| `git` | Version control |
| `gh` | GitHub CLI (PRs, issues) |
| `glab` | GitLab CLI (MRs, issues, pipelines) — install [gitlab-cli-skills](https://github.com/vince-winkintel/gitlab-cli-skills) for full agent support |
| `uv` / `uvx` | Python execution (enforced by orchestrator) |
| `go` | Go development and code review |
| `uvx myk-pi-tools@latest` | PR review, release, and other CLI utilities (invoked on demand via `uvx`) |
| `prek` | Pre-commit hook runner |
| `kubectl` / `oc` | Kubernetes and OpenShift CLI |
| `agent-browser` | Browser automation CLI (navigate, click, screenshot, forms) |
| `trail` | Local code map for `trail_enable` (on by default); the regenerable cache lives in `./graft/` or `.trail/cache/` |
| `jq` | JSON processing |
| `rg` (ripgrep) | Fast recursive search |
| `cr` | CodeRabbit CLI — local AI code reviews |
| `qodo` | Qodo CLI — local code reviews (`/qodo-review`) and structured PR review reads (`qodo --version` exits non-zero when logged out; `~/.qodo/bin/qodo`) |
| `rtk` | Rust Token Killer — CLI command output compaction (`RTK_TELEMETRY_DISABLED=1`; `~/.local/bin/rtk`) |
| `curl` | HTTP requests |

#### `myk-pi-tools` subcommands

| Command | Description |
| --- | --- |
| `uvx myk-pi-tools@latest pr diff` | Fetch PR diff and metadata |
| `uvx myk-pi-tools@latest pr info` | Fetch PR information as structured JSON |
| `uvx myk-pi-tools@latest pr review-brief` | Everything a code reviewer reads before the review, in one output: the diff since the branch left its base, new untracked files, the project rules that apply, learned preferences and earlier findings; `--spec` adds the PR and its issues. Options: `--base`, `--committed`, `--uncommitted`, `--context` |
| `uvx myk-pi-tools@latest pr prepare-review` | Everything `/pr-review` needs before the reviewers start, without a model: clones the PR, reads all comments and the review history, writes one context file for all reviewers, and lists earlier comments that need a verdict and open questions |
| `uvx myk-pi-tools@latest pr publish-review` | Posts the selected findings, answers questions, closes or repeats earlier comments, stores the result and removes the clone. A second run after a failure repeats only what is not done |
| `uvx myk-pi-tools@latest pr post-comment` | Post inline comments to a PR |
| `uvx myk-pi-tools@latest pr store-pr-review` | Store posted PR review comments to `pr-reviews.db` |
| `uvx myk-pi-tools@latest pr check-resolved-threads` | Decide which resolved third-party review threads are still suppressed: runs `git log` in Python (never a shell) against the clone. Fails open — no suppression for an unsafe path, a missing timestamp, or a shallow-clone window |
| `uvx myk-pi-tools@latest pr update-resolution` | Update resolution status for a previously posted review comment. |
| `uvx myk-pi-tools@latest pr get-review-history` | Return complete review history for a PR as JSON (posted, skipped, resolved findings). Used by reviewers to avoid re-raising dismissed findings |
| `uvx myk-pi-tools@latest pr get-skipped-comments` | Get previously skipped review comments for a PR |
| `uvx myk-pi-tools@latest pr claude-md` | Fetch `CLAUDE.md` and `AGENTS.md` content for a PR's repository |
| `uvx myk-pi-tools@latest release info` | Prerequisite validation for `/release`: clean tree, synced remote, commits since last tag (`--no-commits` leaves them out), and canonical repo-local `.pi/prompts/pre-release.md` / `post-release.md` hook detection |
| `uvx myk-pi-tools@latest release read-hook <pre\|post>` | Re-validate and read a `/release` hook from the repo root at execution time (repo-root `O_NOFOLLOW` on POSIX, fails closed for configured hooks on platforms without `dir_fd`/`O_NOFOLLOW` while keeping absent hooks non-blocking, 32 KiB max) — safe from nested subdirectories and across branch syncs. Optional `--metadata-only` re-validates without loading content; optional `--expected-sha256 <sha256>` pins the read to an expected digest |
| `uvx myk-pi-tools@latest release ship` | Everything `/release` does after the approval, in code: `--release TAG=NOTES_FILE` (repeat per package) bumps the versions, opens the pull request, waits for its checks, merges, and creates the releases. Never uses `--admin`. A failure says what was done; `--pr N` continues from the bump pull request |
| `uvx myk-pi-tools@latest release create` | Create a GitHub release with changelog |
| `uvx myk-pi-tools@latest release notes` | Draft the notes for `/release` as JSON, read-only: one entry per pull request in its changelog section, the version the commits ask for (and the other two levels), the tag, and a compare link from a ref that exists. One set per changed package with a `release-map.toml`, else one since the last tag |
| `uvx myk-pi-tools@latest release plan` | Scoped-release plan: which packages changed since their last publish (per-package registry-anchored diff windows). Detection only — no proposed versions. Read-only; requires `release-map.toml` at the repo root — without it, reports lockstep mode and changes nothing (issue #965) |
| `uvx myk-pi-tools@latest release bump-scoped` | Bump ONLY the affected packages' version files. Versions are ALWAYS explicit: `--set NAME=VERSION` per affected package (the versions the LLM/user decided in the `/release` flow) or a global `--version X.Y.Z` — the plan never proposes versions. Each package versions from its own registry history (no global repo-tag guard — no forced jumps for long-skipped packages); tags are per-package `<name>@<version>`. Versions are validated (strict x.y.z, no leading zeros, strictly greater than the registry-published version). Errored packages, undetected version files, or partially-updatable manifests abort before or at the first bad write. Requires `release-map.toml` — without it, exit 1 (use `bump-version` for lockstep) (issue #965). When the repo has a `uv.lock` the bump refreshes it with `uv lock` and reports it under its own `lockfile` key — `updated[]` keeps only version files; a missing or failing `uv` reports `refreshed: false` instead of failing the release. |
| `uvx myk-pi-tools@latest db` | Review database query commands |
| `uvx myk-pi-tools@latest reviews` | Review handling commands (fetch, poll, address, post, store, store-session) |
| `uvx myk-pi-tools@latest reviews items` / `show` / `outcome` / `waiver` | Used by `/review-handler`: tables of the fetched items, the open findings in full, tables of how a review ended, and the check whether the loop may end without a rate-limited CodeRabbit |
| `uvx myk-pi-tools@latest reviews poll` | Poll a PR for review comments until approved or actionable — `--source qodo` reads findings through the `qodo` CLI (structured, with spans and authoritative open/closed status) when the binary is installed and authenticated, and falls back to the GitHub sticky-comment scrape otherwise. Read-only: replies are always posted as GitHub comments via `reviews address` |
| `uvx myk-pi-tools@latest reviews address` | Apply replies/statuses to a fetched reviews JSON, then post and store it (see below) |
| `uvx myk-pi-tools@latest reviews store-session` | Store the findings of a Qodo review session (PR URL or JSON file) in the reviews DB (idempotent; run after each round) |
| `uvx myk-pi-tools@latest memory` | Project memory commands — persistent per-repo learning |
| `uvx myk-pi-tools@latest coderabbit` | CodeRabbit commands (check, trigger, retry) |
| `uvx myk-pi-tools@latest settings get [key ...]` | Resolve settings (project → env → global → default). No args = all keys |

### Scoped releases

By default every release is **lockstep**: all detected version files bump together, exactly as before.
A repo can opt into **scoped releases** by committing a `release-map.toml` at its root
(see this repo's own map for the format): a `[release]` section, one `[[package]]` block per
published artifact (`name`, `registry` `npm`/`pypi`/`npm+pypi`, `version-files`, `paths`,
optional `exclude-paths`, `npm-name`/`pypi-name` overrides for scoped or renamed registry
names), and an optional `[container]` `rebuild-paths` list for repos that publish a container image.

With a map present, `uvx myk-pi-tools@latest release plan` (read-only) reports which packages changed since **their own last publish**:

```bash
uvx myk-pi-tools@latest release plan            # human-readable plan
uvx myk-pi-tools@latest release plan --json     # machine-readable, for tooling
uvx myk-pi-tools@latest release plan --force-package pi-docsite
```

- The last published version comes from the registries (`npm view`, PyPI JSON API) — ground truth that cannot drift from tags.
- Each package's diff window is anchored at the commit where its version file was bumped to
  that published version, so a package skipped for several releases reaches back to its own last publish.
- Global excludes configured in the map (e.g. `tests/`) never trigger a release by themselves;
  multi-registry packages must agree across their registries or they are reported as errored,
  never silently skipped.
- The plan also reports **unmapped changes**: files changed since the last repo tag that
  belong to no package, no exclude, and no container rebuild-path. A change that ships
  nowhere silently is the broken failure mode — the operator maps the path or consciously
  accepts it as release-inert.
- When `[container]` `rebuild-paths` is configured, the container image is reported as needing a rebuild when any
  package ships or a `rebuild-paths` entry changed since the last repo tag.

`uvx myk-pi-tools@latest release bump-scoped` performs the scoped version bump: only affected
packages' version files are written, and any errored package or undetected version file
aborts before a single write. Each package versions from **its own registry history** —
there is deliberately no global repo-tag guard, so a package skipped for several releases
takes the next version after its own last publish (never a forced jump past the global tag
sequence). Tags are **per package** (`<name>@<version>`) and cannot collide. The plan
detects WHAT changed and nothing more. `release notes` proposes the next version of each
package from its own commits (breaking → major, `feat:` → minor, else patch); you confirm or
change it in `/release`, and it is passed as
`--set NAME=VERSION` (without `--set` or `--version`, `bump-scoped` refuses to run).
`/release --auto` takes the proposed versions and skips the approval prompt (while still displaying unmapped changes), and
`/release X.Y.Z` overrides every affected package to that version (taking precedence
over `--auto`). Each shipped package gets its own GitHub release tagged
`<name>@<version>`.

Without a `release-map.toml`, `release plan` reports lockstep mode and nothing else changes —
the generic release flow is untouched.

`reviews address` — bulk-apply replies to a fetched reviews JSON, then post and store it:

```bash
uvx myk-pi-tools@latest reviews address [--json <reviews.json>] [--replies <mapping.txt>] [--set <status>]
```

- `--json`: reviews JSON to process (default: newest `pr-*-reviews.json` in `.pi/tmp`)
- `--replies`: mapping file (`-` for stdin), one rule per line — full syntax:
  - `<numbers> [status]|<reply>` — the numbers of `reviews items` / `reviews show`, like `1,3-5 skipped|<reply>`;
    without a status, `--set` applies
  - `<path>:<line>|<reply>` — matches the finding's full `[line, end_line]` span
  - `<path>:<line>~<fragment>|<reply>` — discriminator: additionally requires the
    case-insensitive `fragment` in the finding's body (targets one of two findings
    whose spans overlap at the same line)
  - `<path>:*|<reply>` — every finding in that file gets the reply (per-file wildcard)
  - `*|<reply>` — matches all pending findings
  - A finding whose span contains another finding's span (nested findings) matches
    only its own reported line; `#` comments and blank lines ignored
- `--set`: target status for matched findings — `addressed` (default), `skipped`, `not_addressed`, or `failed`
- Without `--replies`, pending findings that already carry a reply only get their status flipped (status-only mode)
- Exit code `0` = replies posted and stored; non-zero = nothing matched, validation failed, or posting failed
  (the JSON is kept for retry — re-running with the same or a corrected mapping resumes unposted entries)
- Validation failures change nothing: a rule matching several distinct findings (overlapping
  spans — disambiguate with `<path>:<line>~<fragment>`), or a status `post`
  rejects for Qodo sticky findings (`not_addressed`/`failed`; `skipped` only with an issue-spec-update reply),
  exits non-zero before the JSON is saved

#### Qodo CLI read source (`qodo_cli_state`)

`reviews fetch` / `reviews poll --source qodo` read Qodo findings through the `qodo` CLI's structured
`pr-review-session` tool when the binary is installed and authenticated (probed per process; stdout shows `via CLI`,
and the JSON carries `qodo_cli_state`). Missing/unauthenticated binary, a failed read, or an unknown PR head falls
back to the GitHub sticky scrape (fail open). Read-only: replies are always GitHub comments via `reviews address` —
never `mark-implemented`/`dismiss`. In CLI mode, GitHub review threads duplicating CLI findings (same thread id) are
deduped.

- `qodo_cli_state.approved`: `true` only when review `commit_sha` equals the PR head AND zero open findings AND
  `reviewing` is `false` (a `skipped` auto-run at head with a clean catalog counts as approved).
- `reviewing`: stays `true` until a settled run (`completed`/`skipped`) covers head, so an in-progress run, a missing
  or unrecognized status, or any session behind head never approves and stays on the poller's stuck-review retrigger
  path.
- `review_complete`: surfaced so a skipped/incomplete run is visible without blocking approval.
- `reason`: describes the findings catalog (`no_findings`, `open_findings`, `not_at_head`, or `all_resolved`) and can
  be `all_resolved` while `approved` is `false`.

## Discord Bot

Control your pi sessions from your phone or desktop in a dedicated private Discord server (`DISCORD_GUILD_ID` required).

### Setup

1. **Create a dedicated Discord server & bot:**
   - Create a private Discord server and copy its Server ID (Developer Mode ON → right-click server → Copy Server ID)
   - Go to [Discord Developer Portal](https://discord.com/developers/applications)
   - Click "New Application" → name it (e.g., "pi-agent")
   - Go to "Bot" section → toggle **Public Bot** OFF, enable **Message Content Intent** under Privileged Gateway Intents, click "Reset Token" → copy the token
   - Go to "OAuth2 > URL Generator" → select scopes `bot` and `applications.commands` → select permissions:
     `Manage Channels`, `View Channels`, `Send Messages`, `Send Messages in Threads`, `Read Message History`,
     `Add Reactions`, `Embed Links`, `Attach Files`, `Create Public Threads`, `Manage Threads`, and (optional) `Manage Roles`
   - Open the generated URL → add bot to your dedicated server

2. **Configure:**

   ```bash
   # Create config file
   cat > ~/.pi/discord.env << EOF
   DISCORD_BOT_TOKEN=your-token-here
   DISCORD_ALLOWED_USERS=your-discord-user-id
   DISCORD_GUILD_ID=your-discord-server-id
   # Optional: open access without an allowlist (off by default)
   # DISCORD_ALLOW_ALL=true
   # Optional: how long a pending agent question waits (default 10m, min 30s)
   # DISCORD_PROMPT_TTL_MS=600000
   # Optional overrides (auto-created as per-project categories, "Pi Archive", "#ask-user", and "#pr-ready" when unset)
   # DISCORD_CATEGORY_ID=
   # DISCORD_ARCHIVE_CATEGORY_ID=
   # DISCORD_ASK_CHANNEL_ID=
   # DISCORD_PR_CHANNEL_ID=
   # DISCORD_PR_ALERTS=true
   # DISCORD_CHANNEL_CLEANUP=delete
   # Optional: voice message STT (opt-in via DISCORD_VOICE_STT_*; supports explicit ${VAR} refs like ${GEMINI_API_KEY})
   # DISCORD_VOICE_STT_PROVIDER=gemini   # gemini | openai | cli
   # DISCORD_VOICE_STT_API_KEY=${GEMINI_API_KEY}
   # DISCORD_VOICE_STT_MODEL=gemini-2.5-flash
   # DISCORD_VOICE_STT_URL=
   # DISCORD_VOICE_STT_CMD=whisper-cli -m /path/to/model.bin -f {file}
   EOF
   ```

   Find your Discord user ID: Settings > Advanced > Developer Mode ON, then right-click yourself > Copy User ID.

   > The bot fails closed: it refuses to start without `DISCORD_BOT_TOKEN`,
   > `DISCORD_GUILD_ID`, and `DISCORD_ALLOWED_USERS` (unless you explicitly set
   > `DISCORD_ALLOW_ALL=true`).

3. **Restart pidash:**
   The Discord bot runs inside the pidash server daemon. Restart it to pick up the config:

   ```text
   /pidash restart
   ```

### Discord Commands

| Command | Description |
| --- | --- |
| `/sessions` | Paginated, ephemeral list with watch buttons |
| `/watch session:<n>` | Watch a session by name (autocomplete) |
| `/status` | Current session: model, branch, state, cwd |
| `/stop` | Interrupt the running turn |
| `/compact` | Compact the session's context |
| `/model [value]` | Switch model with live `provider/model-id` autocomplete, or open the model picker |
| `/thinking [value]` | Show or pick the thinking level (`off`…`max` choices) |
| `/tasks [action]` | List open tasks with `[you]` Complete buttons + completion-note Modal, `complete`, `create`, or `delete` pending tasks |
| `/worktrees [action]` | List git worktrees, `prune`, or guarded `remove` with autocomplete and confirmation buttons |
| `/usage [period] [scope]` | Token & `$` cost Embed (`today`/`7d`/`30d`/`all` across `session`/`project`/`all`) |
| `/afk [action]` | Toggle AFK mode (`on`, `off`, or `status`) |
| `/coms [action] [peer] [message]` | Manage COMS peers (`list`, `queue`, `send`, `kill`, `revive`) |
| `/memory [action] [query] [text] [category]` | Manage project memory (`status`, `search`, `add`, `forget`, `dream`) |
| `/mcp [action] [server]` | Manage MCP servers (`list`, live `reconnect`, `login`, `logout`) |
| `/settings [key] [category]` | View effective `pi-config` settings (strictly read-only, secrets masked) |
| `/diff` | Link to the session's diff viewer |
| `/file path:<rel>` | Send a file from the session cwd (8MB max) |
| `/cleanup` | Delete archived session channels in the configured server |
| Any text (session channel or owned thread) | Send as a prompt to the session |
| `/cancel` | Dismiss a pending agent question |

Every top-level session gets its own private text channel grouped under a
collapsible per-project category, with tool calls, redacted tool outputs
(`✅`/`❌` fenced blocks or `.txt`/`.diff` attachments for large outputs), and
condensed thinking blocks tucked strictly into lazy per-turn Work Threads (never
the main session channel) and live subagents in nested read-only Public Threads. Agent
questions arrive in both the session channel and `#ask-user` with
**Approve/Deny** buttons, option buttons (`<= 5` options) or a dropdown (`> 5`
options), and **Reply with text…** / **Other…** native Discord Modals; answering
in either channel or in the TUI disables controls on the session channel copy
and deletes the `#ask-user` mirror. Messages and
interactions outside the configured server (including DMs) are ignored/rejected.

The bot fails closed without `DISCORD_BOT_TOKEN`, `DISCORD_GUILD_ID`, and
`DISCORD_ALLOWED_USERS` (unless `DISCORD_ALLOW_ALL=true`). Commands, reaction
shortcuts (⏹ 🔁 🗑), and every environment variable are documented in
[docs/discord-bot.md](docs/discord-bot.md).

### How It Works

The Discord bot runs inside the pidash server daemon (no separate process):

```text
Discord app (phone/desktop) ↔ Discord cloud ↔ pidash server (localhost) ↔ pi sessions
```

No ports to open — the bot connects outbound to Discord’s API.
The bot starts automatically with pidash when `DISCORD_BOT_TOKEN`, `DISCORD_GUILD_ID`, and `DISCORD_ALLOWED_USERS` are configured.

## Development

See [DEVELOPMENT.md](DEVELOPMENT.md) for tips on testing extensions locally, running tests, and managing Python dependencies.
The repository-wide TypeScript gate is `npm run typecheck` (strict `tsc --noEmit` across all seven projects,
`tests/node/**/*.ts` included via `tsconfig.tests.json`); it also runs as a pre-commit hook when TypeScript
files change. `npm run typecheck:tests` checks the test tree alone.

## Prerequisites

- Linux or macOS. Windows is not supported (WSL counts as Linux).
- [pi](https://github.com/badlogic/pi-mono) (minimum version: **1.11.0**). Pidash uses Pi's `ui_prompt_start` and `ui_prompt_end` events to show prompt wait separately from agent work.
- `gh` CLI (for GitHub operations)
- `uv` / `uvx` (for Python execution and `uvx myk-pi-tools@latest`)

## Workspace Packages

### pi-sidecar

A standalone HTTP sidecar wrapping the Pi SDK, living under `packages/pi-sidecar/`.

| Package               | Language   | Registry |
| --------------------- | ---------- | -------- |
| `@myk-org/pi-sidecar` | TypeScript | npm      |
| `pi-sidecar-client`   | Python     | PyPI     |

CLI commands: `npx pi-sidecar` (start server), `npx pi-sidecar-start` (background start/stop).

`GET /providers` lists registered providers and whether each supports a session API key, even when no models or credentials are available.
The Python client exposes this as `await SidecarClient.get_providers()`.

Optional session transcripts (`RECORD_TRANSCRIPTS=1`, off by default) persist every turn — including full tool-call loops, redacted —
as JSONL under `~/.pi/sidecar/transcripts/` for offline analysis, with age/size retention budgets.

The sidecar's internal agent dir is configurable (startSidecar `agentDir` option / `PI_SIDECAR_AGENT_DIR`, default `/tmp/pi-sidecar-agent`) so
deployments can supply custom providers, auth, and settings — see
[`packages/pi-sidecar/README.md`](packages/pi-sidecar/README.md).

See [`packages/pi-sidecar/README.md`](packages/pi-sidecar/README.md) for full documentation.
See [`packages/pi-sidecar/CONSUMER-GUIDE.md`](packages/pi-sidecar/CONSUMER-GUIDE.md) for integration best practices.

### pi-vertex-claude

Google Vertex AI Claude provider for Pi, living under `packages/pi-vertex-claude/`.

| Package                     | Language   | Registry |
| --------------------------- | ---------- | -------- |
| `@myk-org/pi-vertex-claude` | TypeScript | npm      |

See [`packages/pi-vertex-claude/README.md`](packages/pi-vertex-claude/README.md) for full documentation.

### Claude plan models (`claude-sdk`)

Part of pi-config, with nothing to install: when `claude` is installed and signed in, Pi offers the models of your Claude plan
as `claude-sdk/<model>`. Sign in with `claude auth login`, or set your own token in `CLAUDE_CODE_OAUTH_TOKEN`, which is then
used everywhere. Podman peers always need the token ([how to](docs/claude-sdk-provider.md#sign-in-with-a-token)).
The status line and PiDash show the [plan limits](docs/claude-sdk-provider.md#plan-limits) (`Claude 5h 4% · week 0%`).

### Codex models (`codex-acp`)

Part of pi-config, with nothing to install: when `codex` is installed and signed in with ChatGPT (`codex login`), Pi offers
the Codex models of your ChatGPT plan as `codex-acp/<model>`. Podman peers get a copy of the login
([how it works](docs/codex-acp-provider.md)).

## License

MIT
