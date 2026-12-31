# Repository Structure

```text
pi-config/
├── agents/                          # Specialist agent definitions
│   ├── _partials/                   # Shared agent prompt fragments ({{INCLUDE:...}})
│   ├── api-documenter.md
│   ├── background-job.md
│   ├── bash-expert.md
│   ├── code-reviewer-docs.md
│   ├── code-reviewer-guidelines.md
│   ├── code-reviewer-quality.md
│   ├── code-reviewer-security.md
│   ├── code-reviewer-spec.md
│   ├── debugger.md
│   ├── docker-expert.md
│   ├── docs-fetcher.md
│   ├── e2e-test-executor.md
│   ├── e2e-test-planner.md
│   ├── ts-expert.md
│   ├── conflict-resolver.md
│   ├── go-expert.md
│   ├── java-expert.md
│   ├── jenkins-expert.md
│   ├── kubernetes-expert.md
│   ├── planner.md
│   ├── python-expert.md
│   ├── reviewer.md
│   ├── scout.md
│   ├── security-auditor.md
│   ├── technical-documentation-writer.md
│   ├── test-automator.md
│   └── test-runner.md
├── extensions/                      # Pi extensions (loaded automatically)
│   ├── orchestrator/                # Orchestrator extension
│   │   ├── index.ts                 # Main entry — imports and wires all modules
│   │   ├── agents.ts                # Agent discovery
│   │   ├── unknown-agent.ts         # Answer for an agent that does not exist or cannot be started
│   │   ├── afk-state.ts             # Shared global & session-local AFK state (`/afk`, `/afk --local`, `auto_afk_minutes` timer, `~/.pi/afk.json` watcher + `stat` freshness, return revocation, TUI badge, PiDash sync) (#1540, #1784)
│   │   ├── ask-user.ts              # ask_user tool (exposure: model-only)
│   │   ├── codemode-activation.ts   # Auto-activate Pi 1.6 codemode on session_start (respects --no-tools / --exclude-tools)
│   │   ├── async-agents.ts          # Async background agent infrastructure (fireAndForget, group-aware delivery, onComplete callbacks, async_status tool)
│   │   ├── overlay-dashboard.ts     # Shared fullscreen list→detail overlay (async/cron/tasks/coms/worktree/adopt-skill)
│   │   ├── overlay-dashboard-utils.ts # Pure selection reconcile helpers
│   │   ├── overlay-activity-log.ts  # Shared list/activity live activity log component and async event aggregator (#1417)
│   │   ├── async-status-ui.ts       # /async overlay (`r` revive, `1`/`2` list and activity log, live output detail, plain-text fallback)
│   │   ├── async-status-parse.ts    # Pure output.log JSONL → display line parser
│   │   ├── cron-status-ui.ts        # /cron overlay (uses overlay-dashboard)
│   │   ├── cron-status-format.ts    # Pure cron schedule / next-run display helpers
│   │   ├── cron-precheck.ts         # Optional cron pre-check command, run under bash enforcement before a worker starts (#2095)
│   │   ├── cron-store.ts            # Durable cron envelopes, atomic mutation, and leader locks
│   │   ├── settings-tui.ts          # /pi-config-settings TUI overlay (scrollable left category sidebar, cross-category search, strict scope isolation)
│   │   ├── settings-tui-helpers.ts  # Pure TUI presentation, sidebar window, cross-category search, secret masking & model-picker helpers
│   │   ├── settings-tui-view.ts     # How a setting is shown: name in words, value, source, details
│   │   ├── settings-tui-submenus.ts # Submenu components (input, number, picker, select, string-list, overrides)
│   │   ├── settings-tools.ts        # Structured LLM settings tools: settings_get (codemode, runtime) and approval-gated settings_set (model-only)
│   │   ├── settings-authority.ts    # Unified authorized settings-mutation interface (non-forgeable proofs + pi-ws-server HMAC gate) (#1941)
│   │   ├── async-capability.ts      # Internal ops provider settings lookup (getInternalOpsProvider)
│   │   ├── async-runner.ts          # Standalone async runner (spawned detached)
│   │   ├── worker-jobs-report.ts    # Live output of async jobs for a hub on another machine: worker -> file -> Pi -> hub
│   │   ├── background-command.ts    # Runs one shell command as an async job without an LLM (used by async-runner)
│   │   ├── background-command-tool.ts # The `background_command` tool
│   │   ├── background-move.ts       # `background_key` and `/background`: a running `bash` or `subagent` call goes on in the background
│   │   ├── async-wait.ts            # Shared helper for waiting on async result files
│   │   ├── cron.ts                   # /cron scheduled tasks and session/project scope handling
│   │   ├── dreaming.ts              # Background memory consolidation (inspired by OpenClaw) + memory_dream tool
│   │   ├── dream-finish.ts          # What must happen after a dream; also finishes dreams whose session is gone (issue #2162)
│   │   ├── skill-maintenance.ts     # /adopt-skill + skill_adopt tool, marked-skill write guard, in-turn nudge, provenance + one-line notice
│   │   ├── skill-builder-gate.ts    # Refuses changes to an adopted skill until it was improved with the current `skill-builder` version, and writes that version into it (#2386)
│   │   ├── mandatory-skills.ts      # Opt-in mandatory skill gate (`require-before-work` frontmatter modes `true`/`work` broad gate and `pr` PR/issue-publishing gate, positive work-starting tools + issue/PR/branch/commit/push bash triggers, `PI_SUBAGENT_CHILD`/`PI_COMS_SUPERVISED_PEER` skip, full instruction line coverage via canonical `realpath`, deploy-reload read-state preservation, exemptions, cached discovery, and session/compaction resets; #2058, #2068)
│   │   ├── bash-policy.ts           # Deep bash enforcement policy — unified shell lexing/scanning, DANGEROUS_RULES, Stage-A deterministic mechanics (`evaluateBashStageA`) and Stage-B static checks (`evaluateBashStageBStatic`, `handleDecisionFlaggedDangerousBash`)
│   │   ├── parent-paths.ts          # Clears a flagged bash command with `..` when every path surely stays inside the project (#2368)
│   │   ├── settings-target.ts       # Decides whether a file that a bash command writes to can be the settings file (#2375)
│   │   ├── interpreter-writes.ts    # Finds writes to the settings file in Python and Node code that a bash command runs (#2365)
│   │   ├── bash-decision-stage.ts   # 2-stage bash security coordinator (Stage A deterministic context + escaping-symlink map; Stage B 1-call bundled 5-question decision model with automatic static fallback & attribution) (#1856, #1927)
│   │   ├── plain-read-command.ts    # Literal reads inside the project, which need no decision model
│   │   ├── enforcement.ts           # Thin enforcement hook adapter over bash-decision-stage.ts, bash-policy.ts, restricted-folders.ts, cwd-boundary.ts, tool-permissions.ts, enforcement-rules.ts, and pi-config-review-state.ts
│   │   ├── enforcement-rules.ts     # Enforcement rules engine — trigger matching + action execution for memory-based enforcement
│   │   ├── restricted-folders.ts    # Symlink-safe, boundary-safe restricted_folders gate, Stage-A HMAC-SHA256 grant checks, Stage-B decision handler, and /forget-approvals (#1416, #1856)
│   │   ├── cwd-boundary.ts          # Working-directory boundary guard (`outside_cwd_access`: allow/ask/deny), escaping-symlink map builder (`buildEscapingSymlinkMap`), Stage-A file-tool `realpathSync`, and Stage-B decision handler (#1732, #1856)
│   │   ├── pi-own-paths.ts          # Pi's own folders that `outside_cwd_access` keeps usable (#2290)
│   │   ├── own-skill-script.ts      # Which `bash <script>` calls are the user's own skills and run without a question
│   │   ├── tool-permissions.ts      # Declarative last-match-wins glob tool_permissions, Pi 1.6 annotations selectors, per-host fetch_content approvals, and HMAC SQLite grants (#1450)
│   │   ├── secret-obfuscation.ts    # Opt-in reversible secret obfuscation for context/tool_result (via redaction-spans.ts) and tool_call placeholder restoration (#1413, #1582; 100% local/static)
│   │   ├── untrusted-content.ts     # Delimiter-neutralized <untrusted_tool_result> data fencing + opt-in decision-model indirect prompt-injection scanner (`prompt_injection` quarantine banner) (#1576, #1856)
│   │   ├── external-code-risk.ts    # Reusable 0-3 decision-model risk pre-screen helper (`classifyExternalCodeRisk`) for external scripts, SKILL.md, and postinstall hooks alongside `security-auditor` (#1856)
│   │   ├── extended-autocomplete.ts  # Slash command argument completions (agents, branches, PRs, tags)
│   │   ├── github-autocomplete.ts   # GitHub issue # autocomplete provider
│   │   ├── git-helpers.ts           # Git, PR, and worktree query utilities
│   │   ├── idle-turn-guard.ts       # End the turn on repeated calls that do nothing (`true`, `return "ok"`) or ask the same status question (`async_status`, `TaskList`)
│   │   ├── malformed-response-recovery.ts # Bounded auto-retry on MALFORMED_RESPONSE provider stop reasons (#1333)
│   │   ├── stream-loop-guard.ts     # Abort runaway streaming repetition loops and missing-`<EOS>` hallucinated role-turn continuations via message_update; trim them from context and resume the queue (#1374, #1867, #2088)
│   │   ├── markdown-transformer.ts  # Display-only markdown transforms (memory badges, coms headers, review findings, settings, task/async status)
│   │   ├── parse-model-override.ts  # Parse provider/model-id override strings for subagent model param
│   │   ├── pi-config-review-state.ts # Review state machine (review loop enforcement)
│   │   ├── model-tiers.ts           # Model tiers (free/low/high): user model lists per kind of work and the order they are tried
│   │   ├── resolve-agent-model.ts   # Resolve effective model/provider/thinking for an agent (priority chain)
│   │   ├── review-ui.ts             # Review loop TUI — status bar indicator + transcript status cards
│   │   ├── review-learning.ts      # Read-only write-time `<review-lessons>` recall of addressed review findings (issue #918)
│   │   ├── rule-placeholders.ts     # Rule assembly: frontmatter gates/scoping (alwaysApply/globs/tools/keywords/enabled), {{IF}}/{{IFNOT}} conditionals, {{REVIEW_LOOP_MAX_CYCLES}}
│   │   ├── agents-md-recall.ts      # Pure TS mtime-cached parser & IDF-weighted scorer for hard-capped (<=2 bullets, <=300 chars) turn-time AGENTS.md/CLAUDE.md recall in long/post-compaction sessions (#1975)
│   │   ├── rules.ts                 # Cache-stable rule + pinned memory injection (before_agent_start), scoped lazy rule delivery (tool_call/tool_result), turn-time AGENTS.md recall, pre/post-compaction hooks
│   │   ├── session-search.ts            # Keyword search over past conversation summaries (SQLite-backed via state-db.ts)
│   │   ├── session-spill.ts             # Session JSONL spill writer (<session-dir>/local/<N>.log) & content-addressed blob store (~/.pi/blobs/<sha256>) (#1420)
│   │   ├── tool-result-images.ts        # Limit on old tool-result images sent to the model (`session_kept_images`, #1577)
│   │   ├── auto-compact.ts              # Earlier compaction through Pi's own check (`auto_compact_threshold_tokens` / `_pct`, #1486)
│   │   ├── compaction-guard.ts          # Fail-soft compaction input-budget guard on `session_before_compact` — Stage 1 bulky tool/thinking/bash elision + Stage 2 block capping & oldest-message head-trimming so summarization never starves output tokens (#1762)
│   │   ├── magic-keywords.ts            # Per-turn thinking magic keywords (`ultrathink` / `chillax`) with strict prose-only parser and single-turn restore (#1418)
│   │   ├── advisor.ts                   # Opt-in background read-only advisor/watchdog model (`advisor_enabled`, `advisor_model` provider/model-id, `advisor_interval_turns`) with opt-in decision-model pre-gate (`needs_advisor_intervention`, threshold `>= 0.65`) (#1419, #1858)
│   │   ├── usage-recording.ts           # Off-transcript session usage recording via Pi 1.8.0+ `pi.appendUsage()` for ephemeral subagents, async/cron/dream workers, and advisor (#1641)
│   │   ├── snapshots.ts                 # Git-backed per-turn shadow-tree snapshots with `/undo` and `/redo` commands (`turn_snapshots`) (#1449)
│   │   ├── qa-overlay.ts                # `/qa` human Q&A reader overlay (`qa_overlay_shortcut`), 1-key `pasteToEditor()` quoting (`r`, `1`–`9`), replies of later background turns, and 1-line buried-answer widget hint (#1453)
│   │   ├── stable-codemode-section.ts # Keep the `codemode` prompt section unchanged while MCP servers connect, so the prompt cache survives a reload (#2193)
│   │   ├── state-db.ts                  # Shared node:sqlite WAL state store (.pi/data/state.db, Float32 BLOB embeddings, legacy JSONL migration)
│   │   ├── state-jsonl.ts               # JSONL append log + legacy JSONL helpers (JsonlAppendLog, truncateJsonlFile, parseLastValidLine)
│   │   ├── session-validation.ts    # Session start tool checks, Pi version floor, copy-on-write self-healing of malformed assistant content & interrupted tool calls (`context` + `/repair`), and upgrade changelog notification (#1577)
│   │   ├── nvim.ts                  # Neovim integration (quickfix, /nvim-changed-files)
│   │   ├── status.ts                # /status command + session_status tool — unified session status snapshot (incl. worktree summary)
│   │   ├── status-bar.ts            # Ordered status bar slot registry (afk, time, async, crons, dream, git, worktrees, trail, review, planLimits, 9b-statuspage), 2-line TUI extension status footer renderer, and footer slot span/tooltip wiring (`async`, `crons`, `worktrees`, `ctx`, plus QR tooltips on `pidash`, `pidiff`, `statuspage`)
│   │   ├── status-line.ts           # Git status, worktree count, notifications, container indicator, last-activity timestamp
│   │   ├── worktree.ts              # /worktree zero-arg TUI overlay + worktree_status tool
│   │   ├── worktree-helpers.ts      # Pure worktree helpers (COMS peer matching, remove guards, table/status/prune formatting, clipboard)
│   │   ├── memory-scoring.ts          # Stability-based memory scoring engine
│   │   ├── memory-store.ts            # Deep memory store — owns all topic writes, cache invalidation, score/tombstone updates, secret rejection, quote provenance persistence, lint repair, and embedding upkeep/pruning
│   │   ├── memory-lint.ts             # Deterministic zero-LLM memory lint & repair (expiry/stale archival, same-category normalized dedup) run before dreaming (#1579)
│   │   ├── memory-provenance.ts       # Pending provenance merge, user-message quote verification (`verifySupportQuote`), session user-message tracker, and secret-pattern detection (#1399, #1579)
│   │   ├── memory-contradiction.ts    # Internal NLP contradiction detection helper (clause-scoped polarity + vector narrowing)
│   │   ├── memory-tools.ts            # AI-accessible memory tools (search, reinforce, add, remove, edit, reflect, consolidate)
│   │   ├── memory-embeddings.ts       # Vector embedding support for semantic memory search (fastembed)
│   │   ├── memory-tree.ts             # Read-only topic-file index and hotness scores
│   │   ├── memory-line.ts             # Pure topic-line parser, formatter, and canonicalization helpers
│   │   ├── preference-extractor.ts    # Auto-extract user preferences from conversation
│   │   ├── project-settings.ts        # Deep settings store — schema-driven validation/parsing (settings-keys.json), legacy .jsonc migration, single coordinated cache, source detection, and locked atomic persistence with backups
│   │   ├── pi-service.ts              # /pi-service on|off|status and the one-time hint for hubs that serve other machines
│   │   ├── situation-report.ts        # Token-budgeted memory context for system prompts and pre-compaction standing memory context
│   │   ├── subagent-child-spec.ts     # Shared sync/async subagent child CLI args, prompt, and env builder
│   │   ├── subagent-confirm-bridge.ts # Token-authenticated `pi-ws-server` (`confirm.*` RPC) confirmation bridge forwarding subagent enforcement prompts to interactive parent UI (#1879, #1891)
│   │   ├── subagent-tool.ts         # Subagent tool + runSingleAgent (async-only enforcement for reviewers)
│   │   └── utils.ts                 # Shared utilities (getProjectTmpDir, tryGetSystemPromptOptions, etc.)
│   ├── coms/                        # Inter-agent communication extension (standalone)
│   │   ├── index.ts                 # Entry point — registers coms
│   │   ├── coms-wrapper.ts          # On-demand `/coms` controller — drives `ComsPeerRuntime` and `ComsRegistry` directly (lifecycle, reload, inventory, pidash)
│   │   ├── coms-registry-core.ts    # Pure zero-TUI registry types and helpers (`RegistryRow`, `SupervisionRecord`, `isFreshHeartbeat`, `pickSupervisionRecord`) safe for standalone daemons
│   │   ├── coms-registry.ts         # Unified peer registry (`pi-ws-server` peer query + supervision inventory) and stale/orphan record cleanup
│   │   ├── coms-p2p.ts              # Instantiable P2P peer runtime (`createComsPeerRuntime`, `pi-ws-server` RPC transport, queue drain, tools incl. `coms_local_queue`, inbound queue overlay)
│   │   ├── coms-shared.ts           # Shared utilities: flag parser, state persistence, active-tool sync, response formatting, inbound bundling
│   │   ├── coms-peers.ts            # Peer inventory filtering, stopped supervised peer listing, activity log aggregation, table/detail formatting, spawn/kill planning
│   │   ├── podman-peer-helpers.ts   # Reload-safe TypeScript Podman peer constants, validators, container naming, build status, and async image-resolution helpers (#1568; parity-tested against scripts/podman-peer-image.mjs)
│   │   ├── coms-peers-ui.ts         # `/coms` interactive overlay (`r` revive, `1`/`2` list and activity log, `f` scope, `q` queue, multi-select composer/kill, drilldown, remote badges & attach commands)
│   │   ├── coms-machines-ui.ts      # `/coms-machines` interactive overlay (list, add/mint one-time hashed token, bidirectional SSH/hub probe, enable/disable, rotate token, remove) (#1895)
│   │   ├── coms-describe.ts         # `pi-ws-server` peer workload describe RPC client and validator
│   │   ├── coms-drilldown.ts        # Peer workload drilldown row builders
│   │   ├── coms-workload.ts         # Active-only peer workload counts and formatting
│   │   ├── coms-history.ts          # Size-rotated JSONL message history append/query helpers
│   │   ├── queue-recovery.ts        # Body-free queue recovery previews and atomic clear helpers
│   │   ├── mixed-turn.ts            # Pure mixed-turn detection helpers
│   │   ├── peer-text.ts             # Peer-supplied text sanitization and origin-marker stripping
│   │   └── themeMap.ts              # Theme utilities (forked from disler/pi-vs-claude-code)
│   ├── pidash/                      # Live web dashboard extension (standalone)
│   │   ├── index.ts                 # Entry point
│   │   ├── pidash.ts                # Dashboard logic (connects to pidash daemon, read-only attach for live subagent children, forwards provider response info)
│   │   ├── browser-ops.ts           # #968/#1427 browser operations — settings read/write (project-settings), pi mcp CLI, and worktrees list/detail/prune/guarded-remove (reusing orchestrator/worktree.ts)
│   │   ├── discord-bot.ts           # Thin Discord.js transport adapter wired to discord-ws-hub + discord-session-routing + shared chat bridge
│   │   ├── discord-ws-hub.ts        # Direct `pi-ws-server` `/ws/client` + `/api/*` bridge for Discord (silent replay hydration, zero PiDash fallback) (#1894)
│   │   ├── discord-session-routing.ts # Deep Discord session-routing module (inbound/interaction routing, prompt targets, watch switching, reactions, state hydration, unified session RPC)
│   │   ├── discord-config.ts        # Discord bot env/config resolution, guild-channel settings, and allowlist parsing
│   │   ├── discord-guild-channels.ts # Pure Discord server channel-per-session planner & lifecycle manager (slugging, disambiguation, topic codec, private overwrites, #ask-user & #pr-ready protection, 50-channel cap, in-flight lock, grace timer)
│   │   ├── discord-pr-alerts.ts     # Loopback Status Page poller & #pr-ready transition alerter (restart-safe repo#pr@headSha dedup, green ready Embeds with @mention push, silent in-place merged/updated edits)
│   │   ├── discord-format.ts        # Discord message limits, mention suppression, and formatting defaults
│   │   ├── discord-outbound-files.ts # Outbound Discord file attachments (.md/.diff/.txt) and concise previews for long replies/diffs (#1829)
│   │   ├── discord-voice.ts         # Opt-in Discord & PiDash voice message STT (Google Gemini, Whisper HTTP multipart, and safe execFile CLI fallback + browser upload validation) (#1829, #1844)
│   │   ├── voice-route.ts           # Authenticated, bounded `POST /api/voice/transcribe` route for PiDash InputBar voice-note mic input (#1844)
│   │   ├── discord-commands.ts      # Slash-command payload canonicalization and diffing
│   │   ├── discord-prompt-controls.ts # Discord button/select prompt control builders
│   │   ├── discord-jobs-view.ts     # Async/cron job list rendering for Discord
│   │   └── pidash-ui/               # React + shadcn/ui web dashboard
│   │       ├── src/                 # React source (components, hooks, types)
│   │       └── dist/               # Built output (generated, gitignored)
│   ├── pidiff/                      # Diff viewer extension (standalone)
│   │   ├── index.ts                 # Entry point
│   │   ├── pidiff.ts                # Thin UI daemon lifecycle manager + ws-hub `diff.*` RPC & `diff.changed` registration (#1892)
│   │   ├── diff-ops.ts              # Peer-side hardened git diff/status/file/worktrees/commits executor (#1892)
│   │   ├── lockfile.ts              # Dedicated pidiff PID, port-probe, `.pi/run` lockfile, server-PID, and spawn-lock module
│   │   └── pidiff-ui/               # React diff viewer UI (@pierre/diffs + @pierre/trees; layout in src/App.tsx, SessionPicker and ViewMenu in src/components, deep DiffSessionController in src/lib/diff-session-controller.ts, line counts and patch text in src/lib/file-diff.ts)
│   ├── claude-sdk/                  # Claude plan provider (claude-sdk/<model>), through the user's own claude
│   │   ├── index.ts                 # Registers the models, refreshes them and waits for a sign-in in the background
│   │   ├── runtime.ts               # Downloads the Claude Agent SDK once, without its own copy of claude
│   │   ├── environment.ts           # Finds claude, checks its login, builds its environment
│   │   ├── models.ts                # Reads the plan's models from claude
│   │   ├── limits.ts                # Plan limits from answers and from the usage request, in one unit
│   │   ├── conversation.ts          # One live claude process, Pi's tools offered over in-process MCP
│   │   ├── transcript.ts            # What a live or new process still has to be told
│   │   └── stream.ts                # Claude's messages to Pi's stream events, process lifecycle
│   ├── codex-acp/                   # ChatGPT plan provider (codex-acp/<model>), through the user's own codex
│   │   ├── index.ts                 # Registers the provider when codex is installed
│   │   ├── environment.ts           # Finds codex, its arguments and its environment
│   │   ├── app-server.ts            # Connection to `codex app-server`: requests, answers, events
│   │   ├── limits.ts                # Plan limits in Pi's units, and the request for them
│   │   ├── models.ts                # Login check and the plan's models
│   │   ├── thread.ts                # One live Codex thread per Pi session, whose tool calls Pi answers
│   │   ├── transcript.ts            # Pi's messages as Codex input and history
│   │   └── stream.ts                # Codex events to Pi's stream events, process lifecycle
│   ├── openai-compatible-discovery/ # Config-gated /v1/models discovery on configured providers
│   │   └── index.ts                 # Augments the source provider in Pi's ordinary model picker
│   ├── statuspage/                  # Built-in loopback PR & work Status Page extension (standalone)
│   │   ├── index.ts                 # Entry point
│   │   └── statuspage.ts            # Daemon lifecycle, /statuspage command, TUI status link, PiDash info publisher
│   ├── ws-hub/                      # pi-ws-server lifecycle & peer-client extension (standalone)
│   │   └── index.ts                 # /pi-ws command + daemon_manage("pi-ws") lifecycle, interactive-session /ws/peer registration, pi_ws_port/pi_ws_bind hot-restart (#1889)
│   ├── reload-flag/                 # Agent-triggered extension reload (deploy → flag → ctx.reload → done marker)
│   │   └── index.ts                 # Watches .pi/run/reload.flag; nonce handshake via reload.pending/reload.done
│   ├── shared/                      # Shared extension utilities
│   │   ├── queued-deliveries.ts     # Ledger of extension messages still in Pi's queue, re-sent when a guard abort clears it (#2088)
│   │   ├── oneshot.ts               # Argv oneshot helpers (`pi -p` / `--mode json` skip register)
│   │   ├── provider-stream-log.ts   # Shared provider_stream_event hook (#848; gated on log_providers=debug)
│   │   ├── resolve-binary.ts        # In-process PATH binary resolution
│   │   ├── openai-compatible-discovery.ts # Discovery config, requests, header resolution, cache, diagnostics
│   │   ├── daemon-manager.ts        # Deep shared daemon client & lifecycle manager (spawn, health, WebSocket, heartbeat, reconnect, shutdown, /start|stop|restart|status, daemon_manage tool) — shared by pidash, pidiff, and statuspage
│   │   ├── user-service.ts          # Optional systemd/launchd user service of the hub: unit file, start/stop through it, move from the old four services, status
│   │   ├── web-servers.ts           # Names, ports and logs of PiDash, PiDiff and the Status Page; asks the hub to start or stop one
│   │   ├── ui-bridge.ts            # #968 bidirectional prompt bridging (select/confirm/input in TUI + browser, first answer wins; re-exports hasInteractiveTui)
│   │   ├── pidash-transcript-reducer.ts # Pure browser-safe transcript reducer shared by pidash daemon and pidash-ui (#1398)
│   │   ├── plan-provider.ts         # What claude-sdk and codex-acp share: model cache, registration, waiting for a sign-in
│   │   ├── live-transcript.ts       # What a live conversation of these providers still has to be told
│   │   ├── plan-limits.ts           # Claude and ChatGPT plan limit types, validation, and the text shown by the TUI footer and `pidash-ui` (#2134)
│   │   ├── plan-limits-reporter.ts  # How claude-sdk and codex-acp tell the hub their limits
│   │   ├── session-usage.ts         # Shared zero-dep cumulative session usage & USD cost scanner (`scanSessionUsage`, `formatSessionCostUsd`, `formatSessionCostTooltip`, wire normalizers) used by TUI footer (`status-bar.ts`), `pidash.ts`, `pidash-session-state.ts`, and `pidash-ui` (#1769)
│   │   ├── afk-presence.ts          # Shared zero-dep global AFK presence (`~/.pi/afk.json`, `PI_AFK_FILE`, atomic `0o600` writes, strict presence-only whitelist, `/afk --local` parser) used by `afk-state.ts` and `scripts/pidash-api.ts` (#1784)
│   │   ├── live-ctx.ts              # isLiveExtensionCtx / hasInteractiveTui / resolveSessionStartCtx / firstLiveExtensionCtx
│   │   ├── mcp-settle.ts            # Bounded wait for pending MCP servers before an automatic post-reload turn (#2089)
│   │   ├── session-bridge.ts        # Unified per-session globalThis[Symbol.for(...)] Map bridge (taskStore, workload, malformedRecovery, comsActive, streamLoopAborted) with auto-pruning (#1364, #1374)
│   │   ├── file-lock.ts             # Shared cross-process file/dir locking + syncSleep
│   │   ├── pi-agent-dir.ts          # resolvePiAgentDir, extractAgentDirFromArgv, normalizeAgentDir, withPropagatedPiAgentDirEnv helpers (Pi 1.7.0 `--agent-dir` + `PI_CODING_AGENT_DIR`, used by restore-default-model, last-thinking-level, session-search, openai-compatible-discovery, subagent-child-spec, coms-wrapper)
│   │   ├── log-limits.ts            # Raw readers and size parsing for the `~/.pi/logs` limits; an invalid value deletes nothing (#2091)
│   │   ├── log-retention.ts         # Daily `~/.pi/logs` sweep by age, file size and total size (#2091)
│   │   ├── host-pi.ts               # First Pi entry: publishes the running Pi's `SettingsManager` and `bash` tool to the prebuilt extensions, which import a separate copy of Pi
│   │   ├── pi-version.ts            # Shared process-authoritative MIN_PI_VERSION floor check, semver comparison, per-process caching, and assertMinPiVersionOnLoad() guard across all standalone extensions
│   │   ├── skill-frontmatter.ts     # Shared zero-dep (`node:fs` only) chunked YAML frontmatter reader (`readFrontmatterBlock`, up to 256 KiB), `hasRequireBeforeWork`, `parseRequireBeforeWorkMode`, and `getSkillInstructionLineRange` shared by `mandatory-skills.ts` and `scripts/pidash-api.ts` (#2058, #2068)
│   │   ├── delegated-task-guard.ts  # Cross-module globalThis Symbol guard for delegated subagent task text: `mandatory-skills.ts` registers the PR-mode publishing guard and `subagent-tool.ts` enforces it after chain `{previous}` expansion (#2068)
│   │   ├── pi-upstream-workarounds.ts # Temporary Pi 1.7.0 workarounds (non-overflow HTTP/quota/TPM compaction guard + codemode unfinished-call warning notice; TODO(pi-upstream) revert tags, #1578)
│   │   ├── pi-agent-dir-parser.mjs  # Shared value-aware `--agent-dir` argv parser & tilde/path normalizer (consumed by pi-agent-dir.ts and scripts/coms-peer-supervisor.mjs; typed via pi-agent-dir-parser.d.mts)
│   │   ├── redaction-spans.ts       # Bounded span-based redaction utilities (`addRedactionSpan`, `collectRegexMatches`, `renderRedactionSpans`, surrogate-pair-safe advance) shared by secret-obfuscation & skill-maintenance (#1582)
│   │   ├── secret-patterns.mjs      # Shared built-in credential regexes & env-var secret filters (consumed by secret-obfuscation.ts, skill-maintenance.ts, chat-redact.ts, and scripts/diagnostic-report-collect.mjs; typed via secret-patterns.d.mts)
│   │   ├── decision-model.ts        # Unified opt-in decision-model client (Google Decisions REST `x-goog-api-key` + Pi 1.10 `modelRegistry.classify()`, pre-egress `chat-redact.ts` scrubbing, `AbortController` timeout, strict fallback contract, usage/cost recording, live runtime counters) (#1857)
│   │   ├── chat/                    # Platform-neutral chat bridge (`chat-events.ts`, `chat-bridge.ts`, `chat-redact.ts`, `chat-format.ts`, `chat-prompts.ts`, `chat-attachments.ts`, `chat-picker.ts`, `chat-sessions.ts`, `chat-state.ts`, `chat-types.ts`)
│   │   ├── tool-args.ts             # Fills missing tool arguments from other names agents often send (`prepareArguments`)
│   │   ├── tool-namespaces.ts       # Shared Pi 1.6 ToolNamespace definitions (memory, coms, tasks, trail, runtime) and read-only annotation constant
│   │   ├── compact-message-renderer.ts # Shared compact 1-line / Ctrl+O expandable TUI message renderer primitives (`extractSummaryLine`, `createCompactOneLineComponent`, `createExpandedCustomBox`)
│   │   ├── cache-miss.ts            # Hash-only request snapshots that name the cause of a prompt-cache miss (#2093)
│   │   ├── tui-frame.ts             # The frame, side panel, key hints and state symbols of every fullscreen list and detail page
│   │   ├── tui-tooltip.ts           # Shared zero-dep floating TUI hover/click-pin tooltip controller (`TuiTooltipController`, `renderTooltipBox`, `wrapHoverPreview`) with Kitty/iTerm2 inline image support & cleanup backed by Pi non-capturing overlays (#1614, #1822)
│   │   ├── qr-unicode.ts            # Shared zero-dep QR Code Byte-mode encoder (ECC Level L, Versions 1–6, GF(256) 0x11d RS, BCH(15,5), 8-mask) with Unicode half-block ANSI and grayscale PNG renderers (#1614, #1822)
│   │   ├── lan-host.ts              # Shared daemon bind-address validator (`parseBindAddress`), LAN IPv4 discovery (`resolveLanIpv4`), and reachable-URL builder (`resolveReachableUrl`) used by daemon servers, Discord bot, and footer QR tooltips (#1614)
│   │   ├── podman-image-target.ts   # Shared reload-safe content-hashed Podman peer image target resolution & inspection helpers (re-exported by `extensions/coms/podman-peer-helpers.ts`)
│   │   ├── package-root.ts          # Shared zero-dep package-root resolver (`resolvePackageRoot`) walking up to `package.json`/`settings-keys.json` so depth-2 `extensions/<ext>/` and depth-3 `extensions-dist/<buildId>/<ext>/` resolve identically (#2048)
│   │   ├── podman-peer-spec.cjs     # Single shared zero-dep CommonJS Podman container spec (+ `.d.cts`), mounts, env passthrough, git/qodo/settings staging, and `buildPodmanRunArgs()` reused verbatim by both local (`scripts/podman-peer-image.mjs`, npm `node_modules`-safe) and remote (`extensions/coms/coms-peers.ts`, `/reload`-safe) Podman peers (#1958)
│   │   ├── remote-machines.ts       # Remote machine pool validation, SHA-256 constant-time token hashing/verify, image-status persistence, and platform-safe config bundling (Rex-only transport, zero raw SSH) (#1895, #1928, #1930)
│   │   ├── model-fallback.ts        # Fallback chain for jobs with their own model (job model → main session model → backup_models) and the watch on a subagent process that decides when to move on (#2107)
│   │   ├── rex-remote.ts            # Sole required Rex server remote machine transport backend: both-ends probe, `run`/`capture`/`block call process`/`block close`/`cp`/`forward share` (scoped auth proxy), native remote Podman image builds, `identityFile` shim, and pure Rex Attach (#1928, #1930)
│   │   ├── ws-hub-protocol.ts       # Shared pi-ws-server wire protocol types, frame validation, and remote-caller redaction (#1889)
│   │   ├── visible-context.ts       # Injected messages still in the model's context; used to avoid repeats after `/reload` and `/tree` (#2094)
│   │   ├── ws-hub-client.ts         # Reconnecting WsHub WebSocket client for `/ws/peer` and `/ws/client` (hello handshake, session updates, RPC, events) (#1889)
│   │   ├── thinking-levels.ts       # Zero-dependency canonical Pi thinking levels (`THINKING_LEVELS`, `ThinkingLevel`, `isThinkingLevel`) shared across settings, frontmatter, subagents, providers, and TUI (#1657)
│   │   ├── skill-frontmatter.ts     # Shared zero-dep YAML frontmatter block reader & `require-before-work` mode parser (`hasRequireBeforeWork`, `parseRequireBeforeWorkMode`) shared by `mandatory-skills.ts` and `scripts/pidash-api.ts` (#2058, #2068)
│   │   ├── widget-visibility.ts     # Shared collapse/expand widget state (expanded/collapsed, header-always-visible), globalThis reload persistence, shortcut validation/registration, and ui:toggle-all-widgets bridge
│   │   └── ui/                      # Shared UI components, what all three web pages share (`web-ui.js`: theme, links, keys, sidebar width; `web-ui.css`; dark colors in `theme-tokens.css`, light ones in `light-tokens.css`), CopyButton, ProjectTile, and browser helpers (cn, createBrowserLogger, useSharedWebSocket, copyTextInBrowser)
│   └── providers/                  # Default model restore, thinking-level persistence & opt-in backup-model failover extension
│       ├── index.ts                # Extension entry — delegates to registerSessionRestore & registerBackupModelFailover (skips meta invocations)
│       ├── session-restore.ts      # Unified session_start / model_select / thinking_level_select / session_shutdown restore lifecycle (#1360)
│       ├── restore-default-model.ts # Cold-start restore of saved default (provider-agnostic) after auth-race fallback (#753)
│       ├── last-thinking-level.ts  # Per-model thinking-level persistence, locking, clamping, and policy helpers
│       ├── backup-failover.ts      # Opt-in pre-stream backup-model failover with availability, image-capability, <90% context-fit, thinking clamping & cooldown auto-return (#1580)
│       └── limit-wait.ts           # Waits for the reset of a plan limit, then continues the work (auto_resume_after_limit)
├── extensions-dist/                 # Pre-compiled native ESM build output + single `extensions-dist/index.mjs` barrel (generated by `npm run build:extensions`, gitignored, shipped via `prepack`; #2042)
├── templates/                       # Immutable prompt templates (source files for /create-* commands)
│   └── coms-feature-manager-prompt.md  # Coms feature manager template
├── prompts/                         # Prompt templates (slash commands)
│   ├── afk.md
│   ├── create-coms-feature-manager.md
│   ├── coderabbit-rate-limit.md
│   ├── domain-model.md
│   ├── implement-and-review.md
│   ├── implement.md
│   ├── improve-skill.md
│   ├── pr-review.md
│   ├── query-db.md
│   ├── refine-review.md
│   ├── release.md
│   ├── remember.md
│   ├── report.md
│   ├── retro.md
│   ├── review-handler.md
│   ├── review-local.md
│   └── scout-and-plan.md
├── skills/                          # Bundled skills (auto-discovered by Pi)
│   ├── bug-report/SKILL.md          # Diagnostic bug-report workflow paired with /report (issue #1446)
│   ├── conflict-resolver/SKILL.md
│   ├── skill-builder/               # Create and improve skills (/create-skill, /improve-skill), with skillstat.py
│   ├── systematic-debugging/SKILL.md
│   ├── test-driven-development/SKILL.md
│   └── update-agents-md/SKILL.md
├── rules/                           # Orchestrator rules (auto-loaded alphabetically; lazy files use `alwaysApply: false`)
│   ├── 00-orchestrator-core.md
│   ├── 05-issue-first-workflow.md
│   ├── 10-agent-routing.md
│   ├── 20-code-review-loop.md
│   ├── 25-documentation-updates.md
│   ├── 30-prompt-templates.md
│   ├── 35-memory.md
│   ├── 36-memory-reference.md       # Lazy-loaded (`alwaysApply: false`) memory tables, enforcement triggers & dreaming
│   ├── 40-critical-rules.md
│   ├── 45-file-preview.md           # Lazy-loaded (`alwaysApply: false`) HTML/frontend preview server workflow
│   ├── 46-external-security-audit.md # Lazy-loaded (`alwaysApply: false`) untrusted external code security audit gate
│   ├── 47-cron-manage.md            # Lazy-loaded (`alwaysApply: false`) scheduled cron edit/pause/quiet_on_noop guidance
│   ├── 50-agent-bug-reporting.md
│   ├── 55-coms-protocol.md
│   ├── 56-coms-reference.md         # Lazy-loaded (`alwaysApply: false`) detailed COMS spawning, queues & remote tasks
│   └── 60-task-tracking.md
├── docs/                           # Hand-written docs source (pi-docsite renders HTML, llms.txt, search index)
├── contributing/                   # Contributor docs (repo structure, testing/packaging, enforcement honesty map, disposition audits)
├── development/                    # Contributor deploy scripts (deploy-*.sh; excluded from npm tarball & release-map.toml)
│   ├── remote-hub-target.ts        # Machine of the remote hub and a hash of the server code, for deploy-remote.sh
│   └── remote-servers.mjs          # Runs on that machine: installs, starts, checks and rolls back the servers
├── myk_pi_tools/                    # Python CLI tooling package
│   ├── __init__.py
│   ├── cli.py
│   ├── coderabbit/
│   ├── conflicts/                   # Merge conflicts without a model: show them with their base, join plain additions, check and stage
│   ├── db/
│   │   ├── sqlite_helpers.py        # Shared SQLite path, RO/RW connectors, and idempotent migration engine
│   │   ├── storage.py               # Unified reviews.db storage module (ReviewDB, schema, migrations, title backfill)
│   │   ├── query.py                 # Backwards-compatible re-export shim for myk_pi_tools.db.storage
│   │   └── commands.py              # CLI commands for querying reviews.db
│   ├── github.py                    # Unified GitHub CLI (gh) transport adapter (dependencies, REST, paginated JSON, GraphQL, PR resolution)
│   ├── memory/
│   ├── pr/
│   │   ├── review_brief.py          # `pr review-brief`: diff, rules, earlier findings and spec for a code reviewer
│   │   ├── review_session.py        # /pr-review without a model: prepare-review and publish-review
│   │   └── pr_review_store.py       # PR review comment tracking (pr-reviews.db)
│   ├── release/
│   ├── reviews/
│   └── utils.py                     # Shared utilities (git root, atomic JSON, stderr, backwards-compat re-exports from github.py)
├── scripts/                         # Utility scripts
│   ├── build-extensions.mjs         # Pre-compiles `extensions/**/*.ts` to native ESM in content-addressed `extensions-dist/<buildId>/` + single `extensions-dist/index.mjs` barrel with same-`buildId` factory cache (`npm run build:extensions`, shipped via `prepack`; #2042, #2048)
│   ├── check-architecture.mjs       # TypeScript AST architecture boundary gate (`npm run check:arch`, issue #1581)
│   ├── check-test-isolation.mjs     # Zero-dependency static unit-test isolation gate (`npm run check:test-isolation`, issues #1627, #1916)
│   ├── fail-on-unsent-results.mjs   # Loaded into each test process: a test file that exits before all its results are sent fails (#2389)
│   ├── run-guarded-tests.mjs        # 4-layer guarded test wrapper: ephemeral HOME/XDG/TMPDIR, host env scrub, pkill/killall shims, and settings/daemon/reload.flag tripwires (issues #1659, #1916)
│   ├── httpd.py                     # HTTP file server for file preview (used by rules/45-file-preview.md)
│   ├── pidash-server.ts             # Pidash UI & `/api/*` daemon (subscribes to `pi-ws-server` `/ws/client` + serves `/ws/browser` + Discord bot) (#1893)
│   ├── pidash-discord.ts            # Standalone/embedded Discord bot entry point consuming `pi-ws-server` directly (#1894)
│   ├── pidash-api.ts                # Loopback-only read-only HTTP JSON /api/* surface for pidash (16 endpoints incl. /api/discord + /api/podman-build-status)
│   ├── pidiff-server.ts             # Thin browser UI server consuming `pi-ws-server` `/ws/client` (`diff.*` RPCs & `diff.changed` events; `/ws/browser` only) (#1892)
│   ├── pidiff-git-diff.ts           # Checkout matcher (worktrees, verified Podman sandboxes) and request-diffs validation for pidiff-server
│   ├── statuspage/                  # Built-in general-purpose 2-layer Status Page (Python stdlib + Node SSR)
│   │   ├── network_mounts.py        # `/proc/mounts` network-filesystem detector (never touches the mount)
│   │   ├── statuspage.py            # 2-layer PR & work status generator (Universal Core + composable gates)
│   │   ├── statuspage_server.py     # Loopback-only SSE + multi-repo Hub HTTP server with /api/health, /api/usage & lockfile
│   │   ├── usage_db.py              # Read-only query engine over `~/.pi/statuspage/usage.db` (written solely by pi-ws-server)
│   │   ├── statuspage.html          # Adaptive status page template, always-visible Usage tab (`?view=usage`), & client-side SSE renderer (inlines the stylesheets of `extensions/shared/ui/` via `__SHARED_THEME_CSS__`, its `web-ui.js` via `__SHARED_WEB_UI_JS__` and dynamic SVG favicon via `__FAVICON__`)
│   │   ├── statuspage.render.mjs    # ESM Node SSR pre-renderer
│   │   ├── verify_statuspage.py     # Invariant verifier (generic + strict gated repos)
│   │   └── e2e-checks.schema.json   # Local E2E check record schema
│   ├── pi-ws-server.ts             # Zero-UI control-plane WebSocket & HTTP hub daemon (bearer-token auth, lockfile ~/.pi/pi-ws-server.lock) (#1889)
│   ├── pi-service.ts               # What the service unit starts: reads the global settings and becomes the hub
│   ├── ws-hub/                     # Pluggable pi-ws-server domain handlers (#1889, #1890, #1891, #1892, #1893, #1895)
│   │   ├── auth.ts                 # Bearer token store (SHA-256 digests, constant-time verify, TTL mint/revoke)
│   │   ├── plan-limits.ts          # Sole owner of the plan limits: newest value per plan and account, expiry, 5-minute usage requests (#2134)
│   │   ├── coms-handler.ts         # COMS routing, durable FIFO/priority queues, msg_id dedup, shutdown & confirm.* bridge (#1891)
│   │   ├── diff-handler.ts         # `diff` domain handler routing `diff.{status,changes,file,worktrees,commits,review}` RPCs and `diff.changed` events (#1892)
│   │   ├── hub.ts                  # Domain handler registry, RPC router (`callPeerRpc`), and event broadcaster
│   │   ├── machines-handler.ts     # Remote machines domain handler (`/api/machines`, `machines.*` RPC, SHA-256 bearer auth & source-IP verification) (#1895)
│   │   ├── runtime-handler.ts      # Live SessionViewState, streaming deltas, async subagent registry, cron snapshots, & browser→session RPCs (#1893)
│   │   ├── sessions-handler.ts     # Live session & peer registry domain handler
│   │   ├── tasks-handler.ts        # Cross-session `task.{create,list,get,update,delete}` RPC handler, `task.changed` events, and `GET /api/tasks` (#1890)
│   │   ├── web-servers.ts          # Runs PiDash, PiDiff and the Status Page as children of the hub: start, restart after a crash, stop
│   │   └── usage-handler.ts        # Sole usage.db writer: node:sqlite WAL, idempotent usage.record/usage.sync_batch, hub-stamped machine/remote, GET /api/usage (#2076)
│   ├── serve-ui.ts                  # Shared static UI serving + auto-build for daemon servers
│   ├── pr-retro-collect.mjs         # Deterministic $0 PR + session + check-config telemetry collector (issue #1343)
│   ├── diagnostic-report-collect.mjs # Deterministic $0 runtime snapshot & redacted session warn/error log collector (issue #1446)
│   ├── coms-peer-supervisor.mjs     # Supervised COMS peer launcher & lifecycle manager (native process or opt-in rootless Podman container)
│   ├── podman-peer-image.mjs        # 3-layer Podman peer image hasher, file-locked background pre-warm, and host-agnostic `podman run` argv builder (typed via podman-peer-image.d.mts)
│   ├── podman-peer-entrypoint.sh    # Container entrypoint for rootless Podman COMS peers (gitconfig/gitignore/gh HTTPS auth + RPC stdin-holder)
│   └── install.py                   # Interactive TUI installer for native deployment (questionary)
├── packages/                        # Workspace packages
│   ├── pi-sidecar/                  # HTTP sidecar wrapping Pi SDK (@myk-org/pi-sidecar)
│       ├── src/                     # TypeScript source
│       │   ├── index.ts             # Public API + startSidecar()
│       │   ├── server.ts            # CLI entry point
│       │   ├── sessions.ts          # SessionStore — active sessions, SSE streaming, redaction holdback, abort, transcripts
│       │   ├── provider-runtime.ts  # ProviderRuntime seam + PiProviderRuntime (extension resolution, snapshots, SDK runtime, discovery, session creation, backup failover)
│       │   ├── backup-failover.ts   # Opt-in pre-stream backup-model failover & cooldown auto-return mirrored for sidecar rootDir (#1580)
│       │   ├── http-tool-executor.ts # HTTP-backed custom tool execution
│       │   ├── watchdog.ts          # Health-check poller for companion backend
│       │   ├── pi-version.ts        # Pi SDK version floor assertion
│       │   ├── pi-upstream-workarounds.ts # Temporary Pi 1.7.0 non-overflow HTTP/quota/TPM classifier guard (TODO(pi-upstream) revert tag, #1578)
│       │   └── logger.ts            # Structured logger
│       ├── pi_sidecar_client/       # Python client (pi-sidecar-client on PyPI)
│       │   └── __init__.py          # SidecarClient, call_ai_once, call_ai
│       ├── scripts/                 # Sidecar scripts
│       │   ├── start-sidecar.sh     # Dev launcher (background, tsx from source)
│       │   ├── clean-dist.mjs       # Portable postbuild: strip dist/.gitignore + Python artifacts
│       │   └── enforce-protobufjs-floor.mjs # Postinstall protobufjs version fix
│       ├── tests/                   # Sidecar tests
│       │   ├── test_ts/             # TypeScript unit tests (node:test, incl. backup-failover.test.ts)
│       │   ├── test_python/         # Python client tests (pytest)
│       │   └── e2e/                 # End-to-end live battery (opt-in: pytest -m e2e)
│       ├── examples/               # Usage examples (Python + TypeScript)
│       ├── package.json            # @myk-org/pi-sidecar (npm workspace package)
│       ├── pyproject.toml          # pi-sidecar-client (PyPI)
│       └── tsconfig.json           # TypeScript config
│   └── pi-vertex-claude/              # Vertex AI Claude provider (@myk-org/pi-vertex-claude)
│       ├── index.ts                   # Provider extension entry point
│       ├── test/                      # Tests (vitest)
│       │   ├── vertex-claude.test.ts
│       │   └── vertex-claude.integration.test.ts
│       ├── package.json               # @myk-org/pi-vertex-claude (npm workspace package)
│       └── vitest.config.ts           # Test config
├── .coderabbit.yaml                 # CodeRabbit CLI config (assertive profile, linter selection)
├── Containerfile.peer               # 3-layer Fedora 45 rootless Podman sandbox image for opt-in COMS peers
├── README.md                        # Project README
├── AGENTS.md                        # Contributor rules & navigation pointers (this repo)
├── CODING_STANDARDS.md              # Review-only engineering judgement standards (this repo)
├── pi-config-settings.example.json  # Example project settings file (plain JSON)
├── tests/                           # Test suite
│   ├── node/                        # Node.js tests (tsx + node:test)
│   │   ├── providers/               # index, session-restore, restore-default-model, last-thinking-level, backup-failover, limit-resume tests
│   │   ├── orchestrator/            # Orchestrator extension tests
│   │   ├── pidiff/                  # Pidiff extension tests
│   │   └── shared/                  # Shared tests (oneshot, coms, daemon, pricing-provenance, provider-stream-log, OpenAI-compatible discovery)
│   └── python/                      # Python tests (pytest)
├── package.json                     # Node.js dependencies (extensions)
├── renovate.json                    # Dependency updates (Renovate)
├── tox.toml                         # Test runner config (Python + Node environments)
└── pyproject.toml                   # Python project config (myk_pi_tools)
```

Cross-extension lifecycle hooks (`agent_end`, `turn_end`, `session_shutdown`): see [Async & Runtime Internals](../docs/async-internals.md#cross-extension-lifecycle-hooks).

- **Shared bridge invariant (`extensions/shared/*-bridge.ts`):** mutable `globalThis[Symbol.for(...)]` bridges must key per-session state in a
  `Map<sessionId, ...>` with `session_shutdown` cleanup for multi-session `pi-sidecar` safety unless explicitly allowlisted in
  `tests/node/shared/bridge-session-key-contract.test.ts`.
