# Changelog

## [8.23.0] - 2026-12-29

- **New PiDash Design** — A new Overview page lists all sessions by state and lets you answer waiting
  questions there. The sidebar groups sessions by state or project, the panels are tabs, and the chat
  uses the full width and has a rail to jump to your own prompts. You can type your own answer to a
  question, choose the Pi for a new session, and a refresh returns to where you were. PiDiff and the
  Status Page share the new colours, and all existing controls are still there (#2359).
- **One Diff Viewer For All Projects** — A single PiDiff server next to the hub shows the diffs of all
  sessions, also remote ones. It uses the new setting `pidiff_port` (default 19290);
  `pidiff_stale_lock_timeout_ms` is gone. If you use `/pi-service`, run `/pi-service on` once to add
  PiDiff (#2358).
- **Mandatory Skills Survive A Compaction** — The text of a loaded mandatory skill is sent again right
  after a compaction, so the next edit is no longer refused first (#2355).
- **Agent Costs Are Complete** — The session cost and usage statistics now include agents that keep
  their session, and the compactions, safety checks and paid tools of every agent (#2354).
- **Fewer False Blocks** — Writing known files in `.pi/tmp` and printing a `$(...)` that stays inside
  the project are no longer blocked in many harmless commands (#2347, #2349, #2356).
- **Claude Plan Limits Show Up** — Limits that arrive after a tool call are no longer lost, and
  sessions that use the same `CLAUDE_CODE_OAUTH_TOKEN` share them (#2345).

## [8.22.0] - 2026-12-27

- **Dreaming Reads Peer Sessions** — Dreaming still runs only in your own session, but it now also
  learns from what your Podman peers did, local and remote. The text of each peer turn is saved in the
  project's memory folder on your machine and deleted after a dream has read it. At most 500 turns of
  the last 14 days are kept (#2341).
- **See What A Session Cost Was Spent On** — Hover over the context part of the status line, or over
  the cost in PiDash, to see the cost of the main model, agents, compaction, crons, dreaming and other
  sources below the total (#2342).

## [8.21.2] - 2026-12-27

- **Moved Agents In PiDash** — An agent that you send to the background with Ctrl+B now shows in
  PiDash like every other background agent: in the list, in the count, and with its own card with live
  output and Kill (#2337).
- **Logins Of Remote Peers Stay Valid** — A remote Podman peer no longer loses its subscription and
  MCP logins, and no longer invalidates yours. Your machine renews them and sends the peer the new
  ones. While your machine is off, a peer can use such a login only until it ends (#2338).
- **Linked Settings Are Safe** — Starting a remote peer no longer removes hub tokens and the machine
  list from your `pi-config-settings.json` when that file is a link (#2338).
- **Running Agents Look Running** — Foreground agents that still run show ⏳ instead of
  `✓ 2/2 tasks (no output)`, and the time appears when all ended (#2339).
- **Fewer Blocked Test Commands** — When tests must run in the `test-runner` agent, the rules name the
  commands this applies to, so the model is not blocked first (#2336).

## [8.21.1] - 2026-12-27

- **Default Model Works With COMS** — When COMS started by itself, a new session ignored
  `default_model` and `default_thinking` and used Pi's own default. Now your settings apply (#2331).
- **`/new` Keeps Your Model** — `/new` keeps the model and the thinking level you are using. The
  defaults apply only when Pi starts. If a backup model is active, `/new` returns to your main model.
  A thinking level you change while on the backup model is kept (#2332).
- **Pick The Model Of A Cron** — `/cron` opens the provider and model picker for new and edited crons,
  the same one as in the settings. The form says which model a cron without its own model uses (#2330).

## [8.21.0] - 2026-12-27

- **Podman Peers Have What Your Own Pi Has** — A peer now gets your Pi folder, keys, logins (`.ssh`,
  `.kube`, `gh` and others), tool settings, Git config, environment variables, and the SSH agent. A
  local peer uses your own files; for a remote one they are copied to that machine and deleted when
  the peer stops. The remote peer also gets commits that you did not push, and its memory changes are
  saved on your machine. Use remote machines that you trust (#2324).
- **Default Model In Our Settings** — `default_provider`, `default_model` and `default_thinking`
  choose what a new session starts with, instead of Pi's own `settings.json`. Leave them empty to keep
  Pi's default. `--model` and `--thinking` still win, a continued session keeps its own model, and a
  settings file that is tracked in Git cannot set the model (#2326).
- **Variables For The Service** — `/pi-service env` gives the service the variables of your shell that
  its servers need, such as `GITHUB_TOKEN`. They are saved in `~/.pi/service.env`, readable only by
  you, and `/pi-service off` deletes the file (#2323).
- **Settings Show Their Scope** — The settings screen is green for project settings and blue for
  global ones, in the terminal and in PiDash (#2327).
- **Long Context For Codex Models** — `codex_acp_long_context` lets `codex-acp` models use about 828K
  tokens instead of 272K. Off by default, because input above 272K tokens costs more (#2325).
- **Service Starts In An npm Install** — After `/pi-service on` the hub and PiDash ended at once.
  Services that are already set up recover with this update (#2320, #2323).

## [8.20.0] - 2026-12-26

- **Scripts Of Your Own Skills** — Pi no longer asks before `bash <script>` when the script is in a
  global skill, or in a project skill that Git does not track. Scripts committed in a repository
  still need approval (#2318).
- **Screenshots** — With `outside_cwd_access: "deny"` agents can read, but not change, the screenshots
  in `~/.agent-browser/tmp/` (#2317).
- **Peers Leave No Containers Behind** — On a busy disk a stopped Podman peer could stay in the state
  "Removing". `podman rm -f <name>` removes such old ones (#2316).
- **No Agent Router** — It asked the decision model on every `subagent` call and only logged the
  answer (#2315).

## [8.19.0] - 2026-12-26

- **Optional Service** — `/pi-service on` keeps the hub, PiDash and the Status Page running without an
  open Pi, also after a restart of the machine. Needs no root, off by default (#2312).
- **PiDash Stays Off** — After `/pidash stop` no open or new session starts it again until
  `/pidash start`. With the service on, a restart of the machine starts it too (#2313).
- **No General `worker` Agent** — The main model does small jobs itself or picks a specialist. An
  `agent_overrides.worker` setting has no effect any more (#2311).
- **Remote Sessions In Discord** — The category above the channel shows `[remote]`, and the channel
  keeps the plain project name (#2310).
- **Faster Hub Restart** — The hub no longer waits up to 30 seconds for a client that does not
  answer (#2312).

## [8.18.0] - 2026-12-26

- **Ctrl+B Moves Work To The Background** — Press it while a command or agent runs: the turn ends, the
  work goes on, and its result comes back by itself. Also as `/background`; `background_key` sets
  another key (#2307).
- **Codex Models Of A ChatGPT Plan** — `codex-acp/<model>` uses your own signed-in `codex`. Pi's
  prompt, tools and skills stay in charge; without `codex` nothing changes (#2292). The limits of the
  plan are shown in the status line and in PiDash (#2297).
- **Continue After A Plan Limit** — With `auto_resume_after_limit` a session goes on with your backup
  models and returns to the main model after the reset, or waits and continues. Off by default (#2299).
- **One Clear Look** — `/tasks`, `/async`, `/coms`, `/cron`, `/worktree`, skills and the status line
  (#2295), and settings and `/qa` (#2303) share one layout.
- **One Skill For Skills** — `skill-builder` creates new skills and improves existing ones (#2294).
- **Remote Sessions In Discord** — Channel, header card and `/status` name the other machine (#2305).
- **Git Without Extra Agents** — `git-expert` and `github-expert` are gone; the orchestrator runs `git`
  and `gh` itself. The git settings are still applied by code (#2285).
- **Fewer Agents For Small Jobs** — Many small jobs of the same kind are done one after another instead
  of with one agent each (#2308).
- **Peers Wait For Their Image** — A peer requested while the Podman image is built starts by itself,
  and the agent is told when that fails (#2306).
- **Pi's Own Folders** — `outside_cwd_access` no longer blocks global skills, agents, prompts and logs
  (#2293).
- **Servers After An Update** — The hub, PiDash, PiDiff and the Status Page restart when they still run
  old code (#2287).
- **Backup Models** — Failover also works when a session writes something after the failed answer (#2299).

## [8.17.1] - 2026-12-26

- **PiDiff Loads Less** — The background script of the diff page is 41 KB instead of 12 MB. A
  language is loaded only when a file needs it (#2282).
- **Smaller Package** — Python bytecode no longer ships in the npm package (#2282).
- **Releases** — `release ship` keeps waiting while a required check that is red early can still
  turn green (#2280).

## [8.17.0] - 2026-12-26

- **Reviews Need Fewer Model Requests** — Code prepares and publishes `/pr-review` (#2244), all
  reviewers share one brief (#2263), and findings are read and answered by number (#2247). Reviewers
  start and end the turn at once, and their results arrive in one message (#2272).
- **Monitoring Without A Model** — A cron can run a command without an LLM and report only output
  that is new (#2198).
- **Slow Commands In The Background** — `background_command` runs a slow command and wakes the
  session with the result, without an agent (#2182).
- **Release In One Command** — `/release` drafts notes and versions in code (#2183). After your
  approval one command bumps, merges and creates the releases (#2187).
- **Fewer Turns That Only Wait** — Status polling loops end (#2260), a do-nothing call next to a
  message ends the turn (#2271), and results that need no action start none (#2266).
- **Shorter Git Agents** — `git-expert` and `github-expert` need less than a third of the
  instructions. Git itself writes the commit trailer and sign-off, which needs Git 2.32 (#2251).
- **Merge Conflicts** — `myk-pi-tools conflicts` shows a conflict and joins blocks where both sides
  only added lines (#2256).
- **Mandatory Skills** — The skill text comes with the refusal, which saves a turn (#2215).
- **Memory** — The search needs a fifth of the CPU time (#2268) and lists expired entries last.
  `memory_reflect` and `memory_consolidate` are gone, because search and dreaming do the same
  (#2276).
- **PiDash Sessions** — New session, Switch session and Q&A jump work in a fresh session (#2232).
  Prompt templates and skills sent from the browser are expanded (#2224). Undelivered messages and
  failed new sessions are shown (#2236).
- **PiDash Git Status** — A slow scan keeps the last known status (#2275), and background checks no
  longer block a commit (#2223).
- **Hub Token And Proxies** — The Status Page no longer sends requests to local servers, the hub
  token included, through `http_proxy` (#2242).
- **Servers Survive Bad Requests** — An invalid request URL no longer ends the PiDash or pidiff
  server (#2208).
- **pidiff** — Every changed file is shown, also with names outside ASCII (#2209).
- **Status Page** — A card stays, marked stale, when its checks can't be read (#2240).
- **Usage And Cost** — Turns of a forked session are counted once (#2229).
- **COMS** — Queued messages arrive when a busy peer is back (#2235).
- **Bash Guards** — Only what is really risky is refused (#2185, #2252). Commands for a remote `rex`
  server are allowed (#2217), and a script approval covers `./` spellings too (#2200).
- **Review Prompts** — `/query-db`, `/refine-review` and `/coderabbit-rate-limit` work again, and
  replies of Qodo no longer count as declined findings (#2248).
- **Working Tree** — The review loop never resets your working tree (#2258).
- **Windows** — Not supported. The Windows code is gone, and npm refuses the install there (#2277).

## [8.16.0] - 2026-12-25

- **Model Tiers** — List models for hard, simple and mechanical work in `high_tier_models`,
  `low_tier_models` and `free_tier_models`. Every bundled agent has a tier, so the kind of work
  decides which model runs. A model that fails before any output hands over to the next one. An
  entry in `agent_overrides` still wins, and without lists nothing changes (#2158).
- **Claude Plan Limits** — Sessions on a `claude-sdk` model show the plan limits and reset times in
  the TUI and PiDash. No model call is used for it (#2142).
- **Backup Model Pickers** — Choose `backup_models` with the provider and model pickers in
  `/pi-config-settings` (#2128).
- **Fewer, Better Tests** — The bundled `test-driven-development` skill and the `test-automator`
  agent now write few tests that catch real bugs. Strict TDD is still there when you ask for it
  (#2146).
- **Session Ownership** — A sandboxed peer can no longer register the session of another peer that
  is still connected (#2165).
- **Settings Protection** — Links to the protected settings file are blocked, like direct writes
  (#2153).
- **`/retro` Reads Sessions Again** — The report has session facts again. Secrets are removed before
  a model sees them (#2169).
- **Dreaming** — The dream at quit outlives the terminal (#2163). No automatic dream starts in
  throwaway folders (#2159) or when Pi closes without a saved session (#2167).
- **After An Update** — Crons and background agents of open sessions keep working (#2119).
- **Bash Guards** — Valid commands such as loops over a fixed list or `cd` inside `ssh` are no
  longer blocked (#2145).
- **Peers** — Cancelling a spawn leaves nothing running, remote peers start on the right commit
  (#2144) and use your global settings (#2141).
- **Remote Hub** — The shared hub token is always accepted (#2130), and sessions always reach the
  PiDash of the hub (#2143).
- **Status Page** — Repositories on other machines are no longer mixed up with local folders of the
  same name (#2147).
- **Images** — An image that left the context is sent again when it is read again (#2131).
- **Repository Lookups** — A temporary `git` or `gh` failure is no longer remembered for the whole
  session (#2121).
- **Project Settings In The Home Folder** — The message now explains why they are refused (#2133).
- **Fewer Turns** — `git`, `gh` and waits with a limit run directly, and an agent runs in the
  background only by choice. `sync_agent_max_seconds` is gone (#2152).
- **Tasks Only When They Help** — No timed task reminders in interactive sessions (#2155).
- **Earlier Compaction** — New setting `auto_compact_threshold_tokens` (200,000). Reads are no
  longer blocked for Trail (#2157).
- **Removed Background Learners** — The efficiency collector with `/optimize`, skill suggestions,
  memory promotions and automatic retrospectives are gone. Memory, dreaming and `/retro` stay
  (#2161).
- **Removed Context Trimming** — It made the next request miss the prompt cache. Compaction does
  this job (#2125).
- **Removed Unused Code** — Including the settings `coms_entry_grace_period_ms` and
  `coms_probe_timeout_ms`, which did nothing (#2169).
- **Old Settings** — Settings that no longer exist are ignored, so your settings files keep
  working.

## [8.15.0] - 2026-12-24

- **Built-In Claude Plan Provider** — The `claude-sdk` provider is now part of pi-config, so there is
  nothing extra to install. If `claude` is installed and signed in to a plan, its models appear by
  themselves. After a first download of the Agent SDK they are there at once, and signing in while Pi
  is open works too. Turn it off with `claude_sdk_enabled`. You can remove `@myk-org/pi-claude-sdk`:
  while it is installed, the built-in provider stays off (#2114).
- **Model Fallback For Agents And Internal Work** — With `backup_model_failover_enabled`, agents, cron
  workers, dreaming and the advisor no longer fail when their own model is down or does not answer.
  They move on to the model of the main session and then to `backup_models`, and the result says so.
  The new `job_first_response_timeout_seconds` (120) sets how long to wait for a first answer (#2111).

## [8.14.0] - 2026-12-24

- **Claude Plan Provider** — Use a Claude subscription in Pi through the Claude Agent SDK with the
  new optional package `@myk-org/pi-claude-sdk` (provider `claude-sdk`). The `claude` binary is now
  part of the Podman peer image, and peers sign in with `CLAUDE_CODE_OAUTH_TOKEN` (#2105).
- **Prompt Cache Miss Reasons** — Store with each usage record why a request missed the prompt
  cache, using hashes only and no prompt text (#2103).
- **Cron Pre-Check** — Add an optional `precheck` command per cron. When its output is the same as
  on the last successful run, no worker starts and no model is called (#2102).
- **Log Limits** — Limit `~/.pi/logs` with `logs_retention_days` (14), `logs_max_size` (2G) and
  `log_max_file_size` (50M). Older logs are deleted on the first run after the update (#2099).
- **Single Usage Writer** — Make `pi-ws-server` the only writer of `usage.db`, with writes that are
  safe to retry and a machine name stamped by the hub (#2082).
- **Efficiency Collector & `/optimize`** — Record large outputs, repeated commands and slow tools
  without model calls, and review them with `/optimize` or during dreaming (#2070).
- **Fewer Tokens Sent** — Do not send context again that the model still has (#2101), keep system
  prompt sections stable across reloads (#2098), and trim old tool output only when that frees 10%
  of the context (#2097).
- **Quieter Debug Logs** — Stop writing unchanged state again and again (#2100).
- **Remote Peers With Several Rex Sessions** — Start a remote Podman peer on a machine that runs more
  than one Rex session, which failed before (#2108).
- **Endless Reply Guard** — Stop replies that produce endless whitespace or repeat themselves, and
  remove the repeated tail from the context (#2096).
- **GET-Only Session Lists** — Answer 405 to other methods on `/api/sessions` in PiDash and PiDiff
  (#2086).
- **Status Page Unpushed Detection** — Compare with the PR head, so an old or missing local branch
  reference no longer reports unpushed commits (#2081).
- **Remote Main Sessions** — Show directly started remote Pi sessions as main sessions in all UIs
  instead of as Podman peers (#2079).
- **Remote COMS Auto-Start** — Fix sign-in over WebSocket and HTTP, and wait for the hub at startup
  (#2078).
- **Parallel Calls With Trail** — Stop cancelling parallel tool calls while a `trail_*` call is
  running (#2077).
- **COMS Self-Reload** — End the turn after a queued self-reload and notify the reloaded sessions
  (#2072).
- **Mandatory Skill Triggers** — Ask for `require-before-work` skills only on commands that start
  work, with the modes `true`/`work` and `pr` (#2069).
- **Thinking Override** — Keep the thinking level override across turns with several tool calls
  (#2067).

## [8.13.0] - 2026-12-23

- **`/release --auto` Non-Interactive Releases** — Add `--auto` flag to `/release` (and
  `/release` slash autocomplete) to auto-decide semver bumps from conventional commits and skip
  approval prompts in both scoped and lockstep modes while preserving `unmapped_changes` checks
  and `--dry-run` safety (#2063).
- **Decision Model Provider & Model Pickers** — Add selectable provider and classifier-filtered
  model pickers (plus atomic paired-model clearing and custom-input fallback) for
  `decision_model_provider` and `decision_model_id` in `/pi-config-settings`, `settings_set`,
  PiDash `SettingsPanel`, and `GET /api/settings` (#2061).
- **Opt-In `require-before-work: true` Skill Gate** — Enforce reading skills that declare
  `require-before-work: true` in `SKILL.md` frontmatter before work-starting tools (with symlink
  realpath matching, partial-read coverage, compaction reset, zero-token Q&A pass-through,
  `/api/skills` metadata, and collapsible PiDash `SkillsSection`) (#2059).
- **Plain COMS Peer Busy Indicator** — Remove the gear icon (`⚙`) from the COMS peers TUI widget,
  `formatBusyStr`, and PiDash `ComsPanel` so busy peers render cleanly across all terminals
  (#2057).

## [8.12.1] - 2026-12-23

- **Presence-Only AFK Prompt & Reminders** — Remove merge, release, publishing, and
  elevated-permission workflow instructions from `prompts/afk.md`, `afk-state.ts`, and
  `afk-presence.ts` so `/afk` acts strictly as an away-presence signal (continue current work under
  normal project rules and permissions, skip `ask_user`, and defer interactive approval prompts)
  (#2054).

## [8.12.0] - 2026-12-23

- **In-Overlay TUI Overhaul & Explicit-Save Forms** — Add multiline wrapped overlay footers and
  reusable in-overlay primitives (`InOverlayFormView`, `InOverlayConfirmView`,
  `InOverlayChoiceView`, `InOverlayInputView`) (#2035), embed Remote Machines directly inside
  `/pi-config-settings` and replace `/coms-machines` 6-step wizards (#2039), replace `/cron` and
  `/tasks` sequential wizards with Explicit-Save forms (#2038), eliminate exit-and-reopen loops in
  `/worktree` and `/coms` overlays (#2037), and prompt for `maxPeers` on remote Rex import and
  first enable (#2036).
- **Pre-Compiled Native ESM Extensions & Fast Startup** — Pre-compile extensions into
  content-addressed `extensions-dist/<buildId>/` with a single version-invariant barrel entrypoint
  cutting startup 8–10× and `statx()` syscalls by 93–97% (#2043), with serialized builds,
  previous-build retention, atomic barrel switchover, and split-cache `/reload` fixes (#2051).
- **COMS Self-Reload & Remote Machine Detail Polish** — Add `self: true` to `coms_peer_reload` and
  `--self` to `/reload-peers` (standalone and composable with `all`/`name`) plus PiDash self-reload
  controls (#2047), and fix Remote Machine detail views to read live peers from `pi-ws-server` SoT,
  authenticate `supervision.mark_stopped` on kill, summarize gone Rex block errors, and wrap long
  rows cleanly (#2046).
- **Pi 1.11.0 Compatibility & Installer Reliability** — Bump `MIN_PI_VERSION` to `1.11.0` (#2033),
  align `@`-prefix and Unicode-space path normalization (#2029), adopt Pi 1.11 `commandTransport:
  "env"`, `ModelRuntime.dispose()`, non-chat `models.json` preservation, and model `label`/`rank`
  metadata (#2034), parse JSON `settings.json["packages"]` and verify post-install registration in
  `scripts/install.py` (#2041), and promote `scripts/install.py` as the primary install option in
  `README.md` and docs (#2050).

## [8.11.0] - 2026-12-22

- **`pi-ws-server` Control-Plane Hub & Full Consumer Migration** — Introduce `pi-ws-server` with
  bearer token auth and pluggable RPC handlers as the sole source of truth for live runtime state
  (#1904), migrating PiDash/async/crons (#1905), PiDiff (#1906), cross-session tasks (#1907),
  Discord & Status Page (#1908), COMS & Podman peers (#1909), peer/session reload (#1910), spawn
  slots/waitlists/supervision (#1940), and task stall-checks (#1938), while removing legacy
  wsHub/UDS shims (#1939) and invoking `myk-pi-tools` via `uvx` everywhere (#1963).
- **Rex-Native Remote Machine Pool & Podman Peers** — Add remote machine pools and Podman-only
  remote peer spawning (#1914, #1965, #1966) over Rex (#1937, #1987) with combined local+remote
  capacity and placement preference (#1973, #1992), machine editing (#1982), auto-import of
  remote-only Rex hosts with duplicate-on-add guard (#2010), in-place host renames (#2009),
  hub-host sleep/reboot survival (#1990), content-hashed image auto-sync (#1932), Rex
  `api_revision` compatibility & sync (#1961, #2016), automatic scoped `rex forward share`
  fallback and hub-restart tunnel recovery for firewalled/NAT hosts (#2018), exit-75 `--continue`
  remote peer reloads with async-subagent deferral (#2014), and full teardown directory cleanup
  (#2005).
- **Unified Dream Synthesizer, Contextual Recall & Security** — Unify `pr-retro` and
  `review-learning` collectors into the Dream synthesizer (#1972, #1980), add hard-capped
  turn-time `AGENTS.md`/`CLAUDE.md` bullet recall (#1978), add `protected_branches_exclude`
  (#1950), enforce unified authorized settings mutations (#1947), persist bridged subagent
  `Always allow` approvals (#1999), harden AFK/subagent isolation (#1957), prevent `>32KB` memory
  prompt blackouts (#1967), and enforce the 4-layer mechanical test-isolation harness (#1925,
  #2003).
- **Fedora 45 Standalone Installer & Reliability Fixes** — Fix Fedora 45 `which` shim for
  `agent-browser Chromium`, lazy `questionary`, official `pi.dev/install.sh` &
  `astral.sh/uv/install.sh` auto-install, optional `podman`, and non-interactive `--all` (#2012),
  plus COMS client rebinding (#2002), sender attribution/async deferral (#1996), PiDash InfoBar &
  sidebar polish (#1989, #1993), and Status Page fixes (#1911, #1912, #1954, #1998).

## [8.10.1] - 2026-12-18

- **Safe Foreign-Exec Wrappers & Stage-B Decision Model Authority** — Resolve safe dynamic
  container-exec wrapper variables (`$D exec ...` via verified `echo`/`printf` branches, failing
  closed on conditional/scoped assignments and `PATH`/`IFS` mutation inside the assignment loop)
  in `cwd-boundary.ts`, and remove Stage-B static floor overrides (`outside_cwd`,
  `restricted_folders`, `dangerous_command`) when `decision_model_enabled: true` succeeds while
  keeping Stage-A deterministic guards and error/timeout/malformed static fallback intact (#1885).

## [8.10.0] - 2026-12-18

- **Subagent Security Confirmation Bridge** — Bridge headless subagent security confirmation
  prompts (`dangerous_command`, `outside_cwd_access`, `restricted_folders`, `tool_permissions`)
  over a `0o600` local Unix domain socket under parent `.pi/run/` (with exclusive `0o700`
  `mkdtempSync` fallback) to the interactive parent TUI, with per-spawn 32-byte constant-time
  tokens, FIFO serialization, live AFK/TUI re-checks, child `process.env` credential stripping,
  `AbortSignal` dismissal on disconnect/kill, and fail-closed rejection of oversized prompts
  (#1882).
- **Release Bump-PR Merge Flow** — Remove `--admin` from `/release` bump-PR merge instructions
  and wait for required CI checks before merging with `--merge --delete-branch` (#1880).
- **Test-Runner AFK Isolation & Test-Automator Rules** — Isolate `PI_AFK_FILE` automatically
  (including whitespace-only values, with cleanup) in `scripts/run-guarded-tests.mjs`, add Rule #7
  (*When NOT to write tests*) to `agents/test-automator.md`, and purge redundant test bloat across
  `#1859`–`#1877` (#1881).

## [8.9.0] - 2026-12-18

- **Decision Model Foundation** — Add opt-in decision model client, settings, usage tracking, and
  PiDash telemetry parity (#1860).
- **Security Decision Model** — Add 2-stage bash/cwd/restricted decision path, indirect
  prompt-injection scanner, and external code 0–3 risk rubric (#1861).
- **Advisor Pre-Gate & Specialist Agent Router** — Add opt-in decision model advisor pre-gate and
  dynamic specialist agent intent router with attribution (#1862).
- **Memory, Dreaming & Skills Decision Model** — Integrate opt-in decision model across memory
  contradiction/promotion, dreaming, and skill maintenance (#1863).
- **PiDash Full Settings Editing** — Allow editing all settings in PiDash by removing the
  terminal-only lockout (#1859).
- **Subagent Model Override Gate** — Require user confirmation (interactive TUI) or fail closed
  (headless) before explicit `subagent` `model` overrides configured `agent_overrides[agent]`
  (#1876).
- **Unioned Security Settings Breakdown** — Show exact runtime-unioned effective values and `P+G`
  source attribution for merged security list keys (#1873).
- **Bash Policy HMAC & Subdir Globs** — Allow safe read-only `~/.pi/agent/` subdir globs and inert
  approval-key prose while hardening symlink checks (#1872).
- **Async Runner Terminal Error Handling** — Fail `async-runner` on terminal
  `stopReason=error`/`aborted` and surface retry/error events across TUI and PiDash (#1871).
- **Subagent Skill Maintenance Isolation** — Disable `registerSkillMaintenance` inside
  `PI_SUBAGENT_CHILD` subagents (#1870).
- **Stream Loop Guard Missing-EOS Protection** — Abort hallucinated role-turn continuations when
  EOS is missing (#1869).
- **Rules & AGENTS.md Overhaul** — Cut always-on `rules/` tokens by ~55%, add 4 lazy rules (`36`,
  `45`, `46`, `47`), reset lazy-rule dedup on `session_tree`, wire live external-code
  pre-screening, lock `in_progress`/`completed` `[you]` tasks, and exclude internal agents
  (`planner`/`scout`) from intent routing (#1877).

## [8.8.0] - 2026-12-17

- **Discord dedicated server channel-per-session mode** — Mirror PiDash's 3-level
  project/session/subagent hierarchy as dedicated Discord channels, per-turn Work Threads, and a
  `#ask-user` interactive prompts channel (#1812).
- **Work Thread tool outputs & thinking blocks** — Stream redacted `tool_execution_end` outputs
  (`.txt`/`.diff` attachments for large outputs) and condensed `thinking_delta` blocks strictly
  inside per-turn Work Threads (#1851).
- **Interactive Discord `/tasks`, `/worktrees`, and `/usage`** — Add `[you]` task completion
  Modal with optional note, task create/delete, worktree list/prune/confirmed remove, and `/usage`
  Embed summaries (#1850).
- **Discord turn & session controls** — Add `/steer`, `/followup`, `/undo`, `/redo`, and
  `/new-session` slash commands (#1848).
- **Interactive Discord `/coms`, `/memory`, `/settings` & live `/mcp reconnect`** — Add
  live-session MCP reconnect to both PiDash `McpPanel` and Discord `/mcp`, plus interactive
  `/coms`, `/memory`, and read-only `/settings` (#1849).
- **PiDash `InputBar` voice-note microphone** — Add browser `MediaRecorder` mic button reusing
  shared Gemini/OpenAI/CLI STT while honoring `pidash_bind` IP settings (#1847).
- **Pinned status-only Session Header Card, turn reactions & embeds** — Pin live session status
  embeds (`Pin Messages` + boot re-pin), turn status reactions, `<t:UNIX:R>` timestamps, and Work
  Thread auto-archive on turn completion (#1839).
- **Configurable Discord `ask_user` delay** — Add `discord_ask_delay_minutes` setting (default
  `1m`, `0` = immediate) canceling Discord pings when answered quickly in TUI (#1841).
- **Outbound Discord file attachments & voice STT** — Upload long replies/diffs as
  `.md`/`.diff`/`.txt` attachments, add `/file`, and transcribe Discord Mobile `.ogg` voice notes
  via opt-in Gemini, OpenAI, or CLI STT with explicit `${VAR}` expansion (#1837).
- **Native Discord `ask_user` Modals & slash UX** — Add `Reply with text…`/`Other…` Modals,
  `/model` autocomplete, `/thinking` choices, `/tasks`, and `/afk` (#1838).
- **Dedicated `#pr-ready` Discord alert channel** — Post enriched Status Page PR cards when PRs
  become ready and edit silently in-place to merged (#1834).
- **Clear `#ask-user` unread badge on resolution** — Delete `#ask-user` mirror messages once
  answered, cancelled, or expired (#1835).
- **Discord server-only mode** — Require `DISCORD_GUILD_ID` and remove legacy DM/Forum fallbacks
  (#1833).
- **Stop LLM self-capping on COMS peer spawns** — Enforce `coms_max_concurrent_peers` in code with
  per-session peer-slot waitlist and auto-notify when slots open (#1836).
- **Compact `16×8` inline PNG QR tooltips** — Render compact QR tooltips with `quietZone: 1`
  fallback (#1825).
- **Per-PR Status Page `stage` & `deployed` chips** — Track 3-state `in stage` and `deployed`
  status chips with atomic `.pi/tmp/statuspage/deployed.json` (#1824).
- **Reachable LAN daemon URLs & Status Page lifecycle/NFS fixes** — Resolve user-facing daemon
  links to reachable LAN addresses (#1820), sync TUI status bar slot on external lifecycle changes
  (#1821), and bypass unreachable NFS/network mounts via `/proc/mounts` (#1818).
- **Universal always-on `codemode` & bundled asset access** — Enable `codemode` across subagents
  and cron workers (#1811) and allow read/exec of bundled `pi-orchestrator-config` assets under
  `outside_cwd_access` (#1809).

## [8.7.1] - 2026-12-15

- **Direct release hook execution** — Run detected repo-local `.pi/prompts/pre-release.md` and
  `.pi/prompts/post-release.md` hooks directly via `myk-pi-tools release read-hook` without an
  `ask_user` confirmation prompt (#1800).

## [8.7.0] - 2026-12-15

- **Repo-local `/release` lifecycle hooks** — Support optional `.pi/prompts/pre-release.md` and
  `.pi/prompts/post-release.md` hooks in `/release` (Lockstep and Scoped modes) with
  SHA-256-pinned approval, preview-only `--dry-run`, and repo-root validation (#1797).

## [8.6.0] - 2026-12-15

- **Global AFK presence & `/afk --local`** — Share global AFK presence via `~/.pi/afk.json`,
  scope `/afk <msg>` and `/afk --local` per session, and mark `auto_afk_minutes` global-only
  (#1785).
- **Nested peer sub-trees in Usage** — Nest collapsible COMS peer sub-trees under their owning
  main sessions in Status Page and PiDash Usage (#1781).
- **Zero-LLM Status Page auto-refresh** — Add configurable background refresh cycle
  (`statuspage_refresh_interval_minutes`) with zero-restart hot-reload (#1782).
- **COMS peer model/provider selection** — Support `model` selection in `coms_peer_spawn` across
  native and Podman peers, preserved on `/coms` revive (#1773).
- **Pre-flight external-repo issue rules check** — Enforce read-only target-repo issue
  template/policy inspection in `github-expert` (#1777), scoped strictly to external repos with
  single-command `gh api` invocations (#1788).
- **Live cumulative session cost in PiDash** — Display live session cost in `InfoBar`,
  `SessionSidebar`, and `/api/sessions` (#1774).
- **Podman peer usage collection** — Index Podman sandbox peer session usage in Status Page
  `usage.db` (#1775).
- **Desktop notifications toggle** — Add `desktop_notifications` setting to gate `terminalNotify`
  (#1763).
- **Worktree force-remove confirmation** — Prompt Cancel / Force remove for dirty worktrees in
  `/worktree` TUI and PiDash (#1754).
- **Bottom-to-top project settings inheritance** — Inherit enclosing `.pi/pi-config-settings.json`
  bottom-to-top from canonical `cwd` across nested folders and git repos with hard isolation
  boundaries across Node, PiDash, and `myk-pi-tools` (#1791).
- **Status Page auto-refresh chip alignment** — Match `#auto-refresh-status` styling with
  `#refresh` / `#pidash-link` and move it to the right of the header button group (#1793).
- **Skill script execution under `outside_cwd_access`** — Allow fail-closed read/execute-only
  invocations of installed skill scripts under `outside_cwd_access="deny"` (#1783) and read-only
  access to symlinked skills (#1755), plus eliminate bash false positives on heredocs,
  foreign-namespace exec, and non-path operands (#1747).
- **Skip blocked-only task reminders** — Suppress pending-task reminders in `pitasks` when all
  open LLM tasks are blocked (#1768).
- **Compaction budget guard** — Guard compaction input budget and harden auto-compact handling
  (#1764).
- **Pre-session file-logger buffer sharing** — Share and drain pre-session file-logger buffer
  across module instances (#1761).
- **COMS fixes** — Honor `project` and `include_explicit` filters in `coms_list` (#1751) and
  register signal handlers before writing peer state file (#1757).
- **Non-blocking Trail startup** — Make Trail startup/sync non-blocking and pass `--` before
  query arguments (#1752).

## [8.5.1] - 2026-12-11

- **Remove Linux `bubblewrap` (`bwrap`) from `outside_cwd_access`** — Removed `bwrap` bash
  wrapping and `install_bubblewrap` so real developer CLIs (`bw`/`bw-session`, Stow dotfiles,
  `gh`, `aws`, `kubectl`, `docker`) work without `EROFS`, while keeping tool-layer working-directory
  boundary enforcement (`read`/`write`/`edit`/`grep`/`find`/`ls`, explicit `bash` path scanning,
  `subagent`, `coms_peer_spawn`, `outside_cwd_allowlist`, and `outside_symlinks_cwd_allowlist`)
  intact across all platforms (#1743).

## [8.5.0] - 2026-12-11

- **Working-directory boundary enforcement** — Added `outside_cwd_access` (`allow`/`ask`/`deny`),
  `outside_cwd_allowlist`, target-pinned `outside_symlinks_cwd_allowlist`, Linux `bwrap` write-only
  kernel containment, and PiDash `/api/security` exposure (#1738).
- **Bundled E2E testing agents** — Added `e2e-test-planner` and `e2e-test-executor` specialists,
  de-overlapped `test-automator`, and exposed available agents on PiDash `/api/agents` (#1739).
- **Subshell paren stripping & Podman workspace protection** — Stripped unquoted subshell grouping
  parens in `splitBashStatements()` for `dangerous_command_allowlist` matching and hardened Podman
  sandbox relaxation to protect host-mounted `.pi/memory` and `.pi/data` across group redirects,
  `cd` chains, root globs, and `git reset --hard` (#1734).
- **Inverted Trail search gate** — Blocked shell searches in `trail.ts` only when operands target
  Trail-indexed `mapPaths` (or are statically unknowable), with POSIX/GNU/BSD `find`, `fd`, and
  piped/chained filesystem search parsing (#1736).

## [8.4.2] - 2026-12-10

- **Test hygiene anti-patterns in `test-automator`** — Encoded the 6 mandatory test-hygiene rules
  (table-driven/parametrized tests, no test theater, extend existing files, behavior over cosmetic
  tokens, no doc/source text greps, public contracts over private helpers) in
  `agents/test-automator.md` (#1727).

## [8.4.1] - 2026-12-08

- **Revert opt-in `SKILL.md` frontmatter triggers** — Reverted PR #1711 (`73dee1db`) removing
  `extensions/orchestrator/skill-triggers.ts`, `/api/skills` trigger fields, and PiDash
  `SkillsPanel` (#1713).

## [8.4.0] - 2026-12-08

- **Opt-in compaction-aware `SKILL.md` frontmatter triggers** — Added
  `extensions/orchestrator/skill-triggers.ts` supporting `trigger-keywords`, `trigger-tools`
  (including nested `codemode` calls), and `trigger-bash` with compaction/session-switch resets,
  `read`-deduplication, `disable-model-invocation: true`, trust/restricted-folders/budget guards,
  `/api/skills` metadata exposure, and a collapsible PiDash `SkillsPanel` with Copy buttons (#1711).
- **SQLite state-db float64 mtime reconciliation & deploy-script routing allowlist** — Normalized
  `state-db` equal-timestamp mtime reconciliation against libuv float64 `utimesSync` rounding
  (`0.005ms` tolerance with raw `source_mtime_ms` guard), and allowed `development/deploy-*.sh`
  alongside `.dev/deploy-*.sh` in `enforce_agent_routing` (#1709).

## [8.3.1] - 2026-12-07

- **Trail gate quoted operands & missing external paths** — Preserve quoted positional operands
  containing spaces (with shell-aware bash/PowerShell escaping, `--` option boundaries, POSIX line
  continuations, and pipeline `-` stdin filtering) and exempt `ENOENT` paths whose resolved
  nearest-existing ancestor lies strictly outside the checkout while keeping internal missing paths,
  symlinks into the checkout, and `..` traversals fail-closed (#1706).

## [8.3.0] - 2026-12-07

- **Auto-promote over-limit and penalized sync subagent calls to async** — Automatically promote
  `single`, `parallel`, and `chain` sync `subagent` calls that exceed the sync time limit or
  `syncPenalty` to `async: true` instead of rejecting with an error, auto-filling omitted display
  names, bypassing the missing-`taskId` error (while preserving and validating explicit `taskId`),
  resetting `syncPenalty`, and preserving safe rejection when async is unsupported or in oneshot
  mode (#1703).

## [8.2.0] - 2026-12-06

- **COMS push-wakes, busy-peer reminder suppression & expanded peer badge** — Added debounced
  stalled-idle push-wake, unexpected `Peer left` recovery wake, `hasBusyComsPeers` suppression for
  `pitasks` stale/pending reminders, and `[N peers]` count badge in the expanded COMS widget border
  (#1690).
- **Status Page sidebar repo removal & unified bind-aware admission** — Added hover/focus `×` repo
  remove button with inline `Remove?` confirmation wired to `DELETE /api/repos/<slug>`, and
  replaced `_reject_unless_loopback()` with unified bind-aware admission plus `out_dir` and
  `_serve_file` hardening (#1692).
- **Podman auto `prek install` parity & `isTestRunnerCommand` guard** — Auto-installed `prek` /
  `pre-commit` hooks on Podman peer startup, recognized guarded `node --import tsx --test` and
  `prek run` in `isTestRunnerCommand()` (with heredoc/help-flag hardening), and deduplicated
  verification docs (#1695).
- **Status Page `gh_json` resilience & last-known-good preservation** — Added bounded concurrency,
  transient rate-limit retry/backoff, and last-known-good PR/merged preservation with stale warning
  banner instead of flapping to `0 PRs` or `"could not read PR"` (#1700).
- **Spawned-peer join wake-up** — Woke the spawning session with one-shot `triggerTurn: true` when
  its `coms_peer_spawn` peer joins, including cross-project watchers and `PI_COMS_SPAWN_INSTANCE_ID`
  matching (#1696).
- **Status Page repo-scoped Running agents & always-visible empty sections** — Filtered
  `Running agents` to the selected repository (including linked worktrees and Podman sandboxes) and
  kept `running-agents`, `coms-peers`, `open-issues`, and `merged` sections visible when empty
  (#1693).
- **Status Page header action row** — Stacked `#refresh` and `#pidash-link` on a dedicated
  flush-left row beneath `#meta` (#1688).
- **Exclude interactive TUI sessions from Status Page COMS peers** — Exposed `supervised: boolean`
  on `GET /api/peers` and omitted interactive main Pi sessions from Status Page `COMS peers`
  (#1687).
- **Per-session contextual memory & past-session dedup** — Skipped re-injecting identical
  contextual memories and past-session snippets within the same session (#1697).
- **Async sibling-completion coalescing** — Coalesced rapid bursts of parallel async completions
  into a single `followUp` turn (#1698).
- **Lazy-loaded COMS reference rules** — Trimmed `rules/55-coms-protocol.md` (`-79%`) and
  lazy-loaded `rules/56-coms-reference.md` on COMS mentions/tool calls (#1694).
- **Prompt-cache stability for Trail & review lessons** — Delivered per-turn `<trail>` and
  `<review_lessons>` via non-displayed turn messages so `systemPromptOptions` stays byte-identical
  across turns (#1691).

## [8.1.0] - 2026-12-04

- **Per-agent thinking level override** — Added per-agent `thinking` override with clamped parent
  fallback and unverified-model guards (#1661).
- **Settings precedence & global default seeding** — Switched resolution order to
  `Project > Env > Global > Default` (`Env > Global > Default` for `global_only`), seeded missing
  defaults into `~/.pi/pi-config-settings.json` without modifying existing keys, and hid
  default-matching global values from override views (#1649).
- **Agent routing bash delegation gate (`enforce_agent_routing`)** — Blocked direct top-level
  orchestrator shell invocations that bypass routed specialists (`git-expert`, `github-expert`,
  `test-runner`) with settings, docs, and PiDash parity (#1650).
- **Usage calendar single-day & date-range picker** — Added `from`/`to` `YYYY-MM-DD` filtering and
  scope-aware covering-index `active_days` to Status Page and PiDash `UsagePanel` (#1651).
- **Guarded-runner `PI_AGENT_NAME` isolation & Status Page padding cascade** — Stripped ambient
  `PI_AGENT_NAME` in `scripts/run-guarded-tests.mjs` and `tests/node/helpers/isolated-env.ts`
  (preserving explicit overrides) and scoped `padding-left: 16px` to `div.usage-panel-head` so the
  shared 42px chevron gutter wins across all JSDOM and browser engines (#1675).
- **Multi-target `tee`/`sponge` write guard** — Inspected all positional targets of `tee`/`sponge`
  (including `/usr/bin/tee`, `command`/`env`/`xargs`/`find -exec`, expanding heredocs, and
  arbitrarily nested substitutions) in `bashWritesToPath` (#1673).
- **COMS reload queue test hangs & `SIGTERM` handoff** — Released runtime signal handlers after
  `persistReloadQueue()`, bounded reload-guard `SIGTERM` cleanup, and hardened child/socket
  teardown in `coms-abort-and-reload-queue.test.ts` (#1672).
- **Oversized `TMPDIR` `tsx` `EINVAL` & pre-commit runner** — Normalized `TMPDIR`/`TEMP`/`TMP`
  >70 bytes to `/tmp` across guarded runner, test helpers, and Podman entrypoint, and aligned
  pre-commit hooks to `node --import tsx --test --test-concurrency=4` (#1671).
- **File-preview `httpd.py` bash-policy false positive** — Exempted concrete read-only
  `.pi/agent/npm/` script paths and direct `.pi/tmp/*.log` redirects while keeping
  settings/traversal/dynamic-path guards strict (#1667).
- **Configured daemon bind & LAN cross-links** — Honored `statuspage_bind`, `pidash_bind`, and
  `pidiff_bind` across Status Page, PiDash, and PiDiff, blocked loopback `Origin` on non-loopback
  `Host`, and rewrote loopback cross-daemon URLs with IPv6 canonicalization (#1666).
- **Status Page collapse chevrons** — Unified all main-page collapsible headers to the left-aligned
  14×14 stroked `currentColor` SVG mask chevron matching the sidebar (#1665).
- **`ask_user` widget visibility shortcuts** — Forwarded modal-safe widget toggle shortcuts
  (`Alt+T`/`Alt+C`/`Alt+W`) while `ask_user` is open, honored last-registration-wins ordering, and
  guarded shutdown reactivation (#1663).
- **Unit-test temp-dir isolation & pre-commit guard** — Prevented unit tests from escaping
  repo-internal `TMPDIR` into real project settings via `GIT_CEILING_DIRECTORIES`, static
  `[real-repo-write]` checks, and SHA-256 guarded pre-commit runs (#1662).
- **Status Page git-repo validation & auto-pruning** — Required real git repos, skipped temp dirs,
  and auto-pruned stale Status Page registry entries (#1654).
- **PiDash sidebar Coms cleanup & test auto-connect guard** — Removed separate `Coms` sidebar
  section in PiDash and blocked `NODE_TEST_CONTEXT` processes from auto-connecting to host PiDash
  (#1658).
- **Serialized `settings_set` & JSON string support** — Serialized concurrent `settings_set` calls
  FIFO, skipped paired-model clears on no-op, and accepted JSON-encoded strings for structured
  settings (#1646).

## [8.0.0] - 2026-12-03

- **Breaking: minimum Pi version 1.8.0** — Raised `MIN_PI_VERSION` to `1.8.0` across all
  extensions, Podman peer image helpers, and package metadata without pre-floor compatibility shims
  (#1642).
- **Off-transcript session usage recording (`pi.appendUsage()`)** — Added
  `extensions/orchestrator/usage-recording.ts` and wired ephemeral sync subagents, async/cron/dream
  workers (across watcher, poller zombie, and late-delivery paths with persisted reload protection),
  and background advisor spend into Pi's native session usage while skipping `persistSession: true`
  runs to prevent double-counting (#1642).
- **Per-source (`kind`) usage breakdown across SQLite, PiDash, and Status Page** — Added `kind`
  attribution with automatic legacy DB migration in `scripts/statuspage/usage_db.py`, exposed
  `kinds[]` on loopback `GET /api/usage` (`scripts/pidash-api.ts`), and added collapsible
  `By Source` sections with Copy buttons in PiDash `UsagePanel` and Status Page (#1642).
- **Deduplicate native Google `MALFORMED_RESPONSE` retry** — Skipped follow-up retries in
  `extensions/orchestrator/malformed-response-recovery.ts` on native `google-generative-ai` and
  `google-vertex` adapters (now retried natively by Pi 1.8.0+) while preserving recovery for
  `MALFORMED_FUNCTION_CALL`, `UNEXPECTED_TOOL_CALL`, and non-Google adapters (#1642).
- **Remove Pi-native `image-gen` and `builtin:mcp` mirrors** — Deleted Pi-native `image-gen`
  rules/docs/README mirrors and trimmed `docs/mcp-servers.md` to `pi-config`-specific migration,
  PiDash, and Podman integration only (#1642).

## [7.3.0] - 2026-12-02

- **Always-visible Status Page `Usage` tab with incremental SQLite & PiDash parity** — Added
  incremental byte-offset SQLite indexer (`scripts/statuspage/usage_db.py`) over Pi session JSONLs
  with worktree collapsing, `GET /api/usage` on Status Page & PiDash, collapsible sidebar tree
  (`Usage` → Projects → Sessions collapsed by default, `Repositories` expanded, crisp `14×14px` SVG
  chevrons), 3 focused single-scope pages (Total / Project / Session with per-model breakdowns),
  `Today` default with full URL/`localStorage`/SSE state persistence, and PiDash `UsagePanel`
  parity (#1634).
- **Status Page cross-process `flock`, stale-write guard & strict `OPEN`/`MERGED` PR filtering** —
  Serialized concurrent `statuspage.py` runs per `--out` directory via `0o600` `.statuspage.lock`
  with bounded timeout, blocked stale snapshot overwrites via monotonic
  `fetch_started_at`/`generated_at` (with clock-skew recovery), excluded freshly merged PRs from
  `prs[]`, and preserved open worktree PRs during GitHub search-index lag (#1639).
- **Podman→PiDash host UDS bridge & any-subnet exposure** — Bridged rootless Podman peers to host
  PiDash via `/opt/pidash-bridge/bridge.sock` (`PI_PIDASH_BRIDGE_SOCK`) with host-verified
  container/workspace identity and `/api/health` + `/ws/pi` allowlist, dynamically resolved live
  `pidash_bind` & `pidiff_bind` probe hosts per connection across live rebinds, canonicalized IPv6
  local checks, and supported all `127.0.0.0/8` loopback & non-loopback subnet browser origins
  (#1635).
- **Route procedure candidates silently to Dreaming queue instead of TUI toasts** — Removed the
  noisy `Reusable skill candidate` `ctx.ui.notify` toast from `skill-maintenance.ts`, queued
  sanitized multi-step workflow candidates into locked `0o600` `.pi/memory/procedure-candidates.jsonl`,
  and consumed/drained them in Dreaming Step `3c` & `onComplete` while keeping `/adopt-skill` and
  skill-failure nudges intact (#1637).

## [7.2.0] - 2026-12-01

- **Zero-dep `check-test-isolation` pre-commit hook & CI gate** — Added
  `scripts/check-test-isolation.mjs` enforcing 6 unit-test sandbox isolation rules across TS/Node
  and Python suites with `prek` and `tox` integration (#1630).
- **Node/TS unit-test & logger host isolation** — Guarded `file-logger.ts`, `install-logger.mjs`,
  and `podman-peer-image.mjs` under `NODE_TEST_CONTEXT`, resolved `TASKS_DIR` lazily, and stripped
  `GIT_CONFIG_COUNT`/`GIT_CONFIG_PARAMETERS` in `buildSafeGitEnv` (#1629).
- **Podman entrypoint git-config isolation** — Scoped `HOME`/`XDG_CONFIG_HOME` to `$PEER_HOME` and
  unset `GIT_CONFIG_*` in `scripts/podman-peer-entrypoint.sh` so `git config --global` never
  touches host configs (#1624).
- **SVG favicons & Status Page live green-dot badge** — Added cohesive dark-theme SVG favicons and
  clean `/favicon.ico` handling across PiDash, PiDiff, and Status Page, plus a live `#3fb950`
  green-dot tab badge whenever any hub repo has a PR ready (#1622).
- **Unified TUI hover tooltips, configurable daemon binds & footer QR codes** — Added floating SGR
  hover tooltips across footer slots, overlays (`/tasks`, `/coms`, `/async`, `/pi-config-settings`),
  and collapsed cards, configurable `pidash_bind`/`pidiff_bind`/`statuspage_bind` (`127.0.0.1`
  default) with live `pi-config:settings-changed` auto-rebind, and Unicode QR hover tooltips on
  `pidash`/`pidiff`/`status` (#1617).
- **Dream visibility & project-attached detached subagents in PiDash** — Showed `Dream` and all
  `fireAndForget` subagents read-only in PiDash and attached parent-disconnected/worktree/sandbox
  subagents to their owning project group (#1620).
- **100% Podman peer config parity & unified headless guards** — Mirrored all static global
  (`~/.pi`, `~/.pi/agent`) and project (`.pi`) config files plus `:rw` `memory/`/`data/` into
  Podman peers and unified host-only subsystem guards under `isHeadlessChildSession()` (#1608).
- **Real-time `/async` live streaming** — Streamed inline `text_delta`, `thinking_delta`, rich
  `tool_execution_start`, and deduplicated `tool_execution_update` events live in `/async` detail
  view with scroll-pin vs. auto-follow and PiDash parity (#1615).
- **Shared dark theme CSS tokens** — Unified dark theme surface, border, text, and status tokens
  across PiDash, PiDiff, and Status Page via `extensions/shared/ui/theme-tokens.css` (#1616).
- **Live read-only nested subagents in PiDash** — Attached live subagents read-only nested under
  their parent session with auto-removal on exit and zero Archived clutter (#1613).
- **Removed built-in LSP tooling** — Removed built-in LSP extension, broker, API, and
  installer/container tooling while gracefully ignoring stale `lsp_*` settings (#1609).
- **Full command display in Discord approval prompts** — Removed 500-char truncation and rendered
  clean markdown with balanced chunking in Discord approval prompts (#1604).
- **Native `/qa` tree view** — Powered `/qa` from Pi's native `SessionManager.getTree()` with
  `/tree` labels, multi-branch view, `navigateTree` jump, and PiDash `QaPanel` parity (#1602).
- **Podman orphan-process reaping & `rtk proxy` unwrapping** — Reaped orphaned descendants in Podman
  peer containers and unwrapped `rtk proxy`/`bypass`/`--` in `bash-policy.ts` (#1599).
- **TypeScript AST architecture boundary gate** — Added `scripts/check-architecture.mjs` AST
  boundary enforcement (`npm run check:arch`) (#1596).
- **Bounded span-based secret redaction & skill/overlay curator** — Added ReDoS-bounded span
  redaction (`extensions/shared/redaction-spans.ts`) and post-task skill/overlay curation (#1598).
- **Opt-in backup-model automatic failover** — Added opt-in pre-stream backup-model failover with
  configurable cooldown auto-return to primary (#1594).
- **Universal non-TUI UI/Discord prompt guard** — Blocked gated commands immediately in non-TUI
  sessions via shared `hasInteractiveTui(ctx)` without hanging on UI/Discord prompts (#1605).
- **Optional workflow CLI tools in `scripts/install.py`** — Offered selectable `qodo`, `rtk`, and
  `gh` installs in Step 7 aligned with `Containerfile.peer` (#1593).
- **Delimiter-neutralized untrusted tool-result fences** — Wrapped untrusted tool results with
  delimiter-neutralized data fences (#1586).
- **Host `qodo` CLI & auth mirroring into Podman peers** — Mirrored `~/.qodo` into rootless Podman
  COMS peers (#1592).
- **Non-overflow HTTP/quota guard & codemode call annotation** — Guarded non-overflow HTTP/quota
  errors from false context overflow and annotated pending codemode calls (#1587).
- **Session self-healing & batched image pruning** — Self-healed malformed assistant messages,
  closed interrupted tool calls, and pruned old tool-result images with prompt-cache-friendly batch
  hysteresis (`session_kept_images`) (#1588).
- **Zero-LLM memory lint, provenance & secret guard** — Added deterministic memory linting, quote
  provenance tracking, and secret guards (#1589).

## [7.1.1] - 2026-11-29

- **Unconditional CodeRabbit `--no-wait-rate-limit` handling** — Honored `--no-wait-rate-limit`
  (`--exit-on-rate-limit`) in both standalone and dual Qodo+CodeRabbit `/review-handler` modes with
  exact-HEAD waiver checks, and emitted `--no-wait-rate-limit` from Status Page
  `recommended_review_command()` whenever CodeRabbit is active (#1575).
- **Sole-authority `coms_peer_sandbox` enforcement** — Removed the `sandbox` override parameter
  from `coms_peer_spawn` so the global `coms_peer_sandbox` setting unconditionally governs native
  vs. rootless Podman spawning and revival with fail-closed behavior (#1572).
- **Global gitignore in `pidiff` and Podman peers** — Honored host `core.excludesfile` in `pidiff`
  (preserving `GIT_CONFIG_GLOBAL=/dev/null` isolation) and mounted host global gitignore read-only
  at `/opt/gitignore.global:ro` inside Podman peer sandboxes (#1573).
- **Reload-safe Podman helpers** — Moved extension-imported Podman helpers to jiti-reloadable
  `extensions/coms/podman-peer-helpers.ts` to eliminate `/reload` stale Node `.mjs` ESM cache
  crashes (#1571).
- **Inline dirty worktree indicator on Status Page** — Displayed `dirty: N file(s)` inline on
  worktree rows and PR cards and dropped the redundant standalone Worktree health card when all
  dirty worktrees are already shown inline (#1570).

## [7.1.0] - 2026-11-29

- **Built-in general-purpose Status Page daemon** — Added loopback-only 2-layer Status Page daemon
  (`scripts/statuspage/`, `extensions/statuspage/`, `/statuspage`, `daemon_manage(name="statuspage")`)
  with Universal GitHub + pi-config Core, composable optional gates, TUI OSC 8 status link, PiDash
  `InfoBar` deep-link, and `/api/daemons` + `/api/status` parity (#1556).
- **2-line TUI extension status footer** — Added a 2-line `ctx.ui.setFooter()` layout grouping
  workspace/activity on Line 1 and clickable daemon links (`pi-diff · pi-dash · status · coms`) +
  overflow on Line 2 without `...` clipping, placing `9b-statuspage` immediately after `pi-dash`
  (#1558).
- **Status Page Layer 1 GitHub merge readiness & dual AI reviewer live detection** — Enforced
  fail-closed `mergeStateStatus` + `can-be-merged`/`verified` gating strictly AND'ed with active
  Layer 2 gates, live-PR-only dual Qodo + CodeRabbit detection (ignoring stale disk config
  markers), `Worktree health` card with visible dirty worktree details, and dynamic header/summary
  text (#1560).
- **Dual-mode CodeRabbit rate-limit waiver** — Added `--no-wait-rate-limit` and automatic dual-mode
  waiver in `/review-handler` Phase 9 (`asyncKill` sleeping rate-limited CodeRabbit worker once
  Qodo approves at HEAD with `0` open threads and non-`BLOCKED` state) plus amber
  `CodeRabbit: rate-limited (Qodo approved)` pill on Status Page (#1563).
- **Configurable Podman sandbox resources & max concurrent peers** — Added
  `coms_peer_sandbox_pids_limit` (default `512`), code-enforced `coms_max_concurrent_peers`
  (default `5`, `0` = unlimited, atomic lock + slot reservations excluding interactive TUI
  sessions), hardened `coms_peer_sandbox_memory` validation, startup-cached
  `Host: <cpus> CPUs · <ram> GiB RAM` display in `/pi-config-settings` TUI & PiDash `SettingsPanel`
  (`GET /api/settings`), and peer resource/cap exposure on `GET /api/peers` & PiDash `ComsPanel`
  (#1564).

## [7.0.0] - 2026-11-29

### ⚠️ Breaking Changes

- **Minimum Pi version 1.7.0 & retired `extensions/image-gen/`** — Bumped `MIN_PI_VERSION` to
  `1.7.0` with fail-closed version checks across all standalone entrypoints and removed pre-1.7.0
  compatibility shims (#1511); retired the standalone `generate_image` tool (`extensions/image-gen/`)
  and `image_model` / `PI_IMAGE_MODEL` setting in favor of Pi's native `codemode`
  `models.generateImages()` API (#1461).
- **Removed legacy standalone run-in-container stack** — Deleted root `Dockerfile`, `entrypoint.sh`,
  `init-entrypoint.sh`, `scripts/remap-node-identity.sh`, and `scripts/docker-safe` while keeping
  the rootless Podman COMS peer sandbox (`Containerfile.peer`) intact (#1530).

### ✨ Features

- **Rootless Podman COMS peer sandboxes** — Added opt-in rootless Podman container sandboxes for
  supervised COMS peers (`coms_peer_sandbox`, `coms_peer_spawn(sandbox: "podman")`) (#1516),
  spoof-proof container-local destructive bash relaxation (#1533), read-only mirroring of host
  skills/agents/prompts/packages (#1538), live `pidiff` workspace support & deep-linking via
  per-container `0700` Unix sockets (#1543), and `🐳` vs `💻` runtime icons across TUI COMS widget,
  `/coms`, `GET /api/peers`, and PiDash (#1549).
- **PiDash loopback `/api/*` surface & UX overhaul** — Added 15 loopback-only read-only
  `GET /api/*` JSON endpoints (#1521), nested same-project supervised COMS peers under their parent
  LLM with persisted collapse toggles (#1531), `?session=` & `?peer=&project=` URL deep-linking
  (#1539), 1-line collapsible `async-agent-result` & `coms-*` custom cards with top-level
  `custom_message` JSONL replay (#1548), tab title sync + pin/archive/Needs Attention sidebar
  (#1457), universal Copy buttons & full tool outputs (#1485), and `rootcoz` WCAG AAA dark-theme
  contrast (#1532).
- **Auto-AFK prompt timeout & `/afk` template** — Added `auto_afk_minutes` setting with safe
  discard/deny prompt timeout across `ask_user` & bridged UI prompts, shared AFK state, PiDash AFK
  badge parity (#1541), and built-in `/afk` prompt template (#1518).
- **COMS lifecycle & auto-start** — Added `coms_auto_start` (default `true`) for interactive TUI
  sessions (#1522) and adopted Pi `1.7.0` idle RPC `ctx.shutdown()` for graceful supervised peer
  teardown (#1524).
- **TUI productivity & Pi `1.7.0` adoptions** — Added `/qa` overlay & `Alt+Q` 1-key quoting
  (#1483), compact 1-line TUI message renderers for async & COMS results (#1482), opt-in LSP
  diagnostics + startup summary (#1462, #1515), `auto_compact_threshold_pct` (#1497), scope-aware
  `settings_get` / `settings_set` tools & redesigned `/pi-config-settings` sidebar (#1484),
  `quiet_on_noop` cron mode (#1469), diagnostic `/report` command & skill (#1463), per-turn
  `/undo`/`/redo` file snapshots (#1459), and domain-scoped `tool_permissions` (#1456).

### 🐛 Bug Fixes & Maintenance

- **PiDiff & PiDash fixes** — Fixed `getLog()` leading-newline hashes breaking `Commits` compare,
  unclipped `Compare` + `⇄` Swap buttons & smart Base/Head defaults (#1545), connected supervised
  COMS RPC peers to PiDash (#1472) & PiDiff deep-links (#1520), trimmed trailing blank lines on
  message cards (#1535), and restored TUI parity across Tasks/Coms/Memory/MCP panels (#1514).
- **Reliability & safety fixes** — Fixed `renderAfkBadge` detached `theme.fg` crash on `/afk`
  (#1554), removed `<N> nodes` count from the TUI Trail footer (#1553), cleaned up unregistered
  `.worktrees/` ghost folders (#1523), counted peers running async subagents as busy (#1525,
  #1468), recovered `jiti-cli` launcher after `pi update` (#1519), supported Pi `1.7.0`
  `--agent-dir` (#1506), allowed single-quoted Markdown `~/.pi/agent/` paths in `bash-policy.ts`
  (#1517), removed 3-in-a-row bash repeat block (#1474), and fixed Linux `install.py` (#1465).

## [6.2.0] - 2026-11-26

- Added opt-in reversible secret obfuscation (`secret_obfuscation`, `.pi/secrets.jsonc`) and
  agent-edit-protected `restricted_folders` with symlink/ANSI-C-safe bash inspection,
  HMAC-authenticated SQLite tiered approval grants, and `/forget-approvals` (#1432).
- Added PiDash Worktrees side panel with full feature parity to TUI `/worktree` (worktree list,
  detail drawer, dirty counts, PR links, COMS peer badges, guarded single/bulk remove, and prune)
  (#1435) and a compact count-only InfoBar worktree indicator with a two-row layout preventing
  horizontal clipping (#1441).
- Added per-turn thinking magic keywords (`ultrathink` / `chillax`, gated by `magic_keywords`)
  and an opt-in read-only background advisor/watchdog (`advisor_enabled`, default `false`,
  configurable `advisor_model` in `/pi-config-settings`) (#1431).
- Added agent revive (`r`) and a live Activity Log (`[1]`/`[2]`) across `/async` and `/coms`
  TUI overlays (#1425).
- Made `# Project Memory` prompt-cache-safe with pinned startup injection, preserved standing
  memory across compaction, and added frontmatter-scoped lazy rule loading (#1424).
- Added session JSONL spill externalization (`<session>/local/<N>.log`), content-addressed image
  blob externalization (`~/.pi/blobs/<sha256>`), and mechanical pre-compaction elision (#1423).
- Fixed COMS empty/whitespace peer responses triggering Gemini 400 model-ending turn errors
  (`formatComsResponseBody` + `triggerTurn` guard) (#1443), wedged `followUp` inbounds on abort,
  and atomic `0600` reload-queue persistence across `/reload` (#1436).
- Fixed mid-turn `reload-flag` freeze by deferring reloads until idle, bounding `waitForIdle()` to
  15s, and resetting the `triggered` latch with exponential backoff on incomplete reloads (#1440).
- Added bounded fast idle task reminders (`task_headless_idle_reminder_minutes`, default `2`,
  `[1x, 2.5x, 5x]` backoff capped at 3 nudges) for headless supervised COMS peers (#1437).

## [6.1.0] - 2026-11-26

- Adopted Pi 1.6.1 `blockedKind` (OSC 7501 Program Status Kind) in `ui-bridge.ts` and
  `enforcement.ts` (`confirm()` defaults to `"permission"`, dangerous-bash approval selects pass
  `{ blockedKind: "permission" }`, forwarded on both custom and fallback dialogs) (#1411).
- Passed `--type text/plain` to `wl-copy` in `worktree-helpers.ts` for Wayland/Klipper clipboard
  compatibility (#1411).
- Registered `after_provider_response` in `provider-stream-log.ts` to log HTTP 4xx/5xx provider
  responses at `warn` with allowlisted truncated retry headers (`retry-after`, `x-request-id`,
  `request-id`, `cf-ray`) while keeping chunk-level stream logging gated on debug (#1411).
- Surfaced `details.fullOutputError` warnings inline on both direct and async-agent PiDash tool
  cards (`pidash-transcript-reducer.ts`) and documented `compat.supportsStrictMode` for custom and
  gateway-prefixed Gemini 3+/4 models in `docs/pi-sidecar.md` (#1411).

## [6.0.0] - 2026-11-25

- **BREAKING CHANGE:** Simplified `/tasks`, `/cron`, `/coms`, `/worktree`, `/pi-config-settings`,
  and `/adopt-skill` to zero-arg TUI overlays with `Space` multi-select; renamed `/async-status`
  to `/async`; removed `/coms-queue`, `/dream`, and `/dream-auto`; and added `dream_auto_enable`
  setting (#1396).
- **BREAKING CHANGE:** Removed `/external-ai`, `/external-ai-models-refresh`, `myk_pi_tools/ai_cli`,
  and external AI CLI installs (#1389).
- Consolidated 5 project JSONL state stores (`memory-scoring`, `memory-embeddings` as Float32 BLOBs,
  `memory-provenance`, `session-search`, and worktree-scoped `pi-config-review-state`) into a
  `node:sqlite` WAL database (`.pi/data/state.db`) with lossless migration (#1401) and added v1 → v2
  `migrated_stores` schema upgrade for `source_mtime_ms`/`source_size` (#1407).
- Replaced `pidash` raw WS delta `eventBuffer` replay with a single canonical `session_snapshot`
  frame and shared transcript reducer on browser watch/reconnect (#1400).
- Blocked `ask_user` in non-TUI supervised COMS peers (`PI_COMS_SUPERVISED_PEER=1`, `mode !== "tui"`
  guard, `interactive_tui` rules predicate, `coms_send` routing) and fixed `coms-p2p.ts` /
  `live-ctx.ts` stale-ctx reload crash and untracked 60s cleanup timers (#1404).
- Added 7 LLM parity tools (`async_status`, `session_status`, `worktree_status`, `daemon_manage`,
  `skill_adopt`, `memory_dream`, `coms_local_queue`) (#1390) and `cron_manage` `edit`/`pause`/`resume`
  actions (#1382).
- Added live bound async agent badge (`[⏳ ...]`) on tasks widget rows (#1388) and trigger-keyword
  descriptions across shipped skills and skill-creation rules (#1387).
- Fixed TUI overlay multi-select Kitty CSI-u / non-Latin key handling, inline feedback banner,
  `N selected` badge, Esc-clears-selection, detail-view selection persistence, shared optional-note
  dialog on bulk `d`, and single/bulk `u` (reopen/undone) in `/tasks` (#1393).
- Clarified in `rules/60-task-tracking.md` and task tool descriptions that agents must delete
  still-pending obsolete `[you]` tasks once verified done externally (#1408).

## [5.1.0] - 2026-11-23

- Added opt-in post-merge PR retrospective (`/retro` prompt, collector script, and `pr_retro`
  setting) (#1350).
- Added streaming assistant repetition/degeneration loop abort guard (`stream-loop-guard.ts`) on
  `message_update` with per-session COMS abort-reply protection (#1375).
- Fixed `coms-welcome` banner to never force `triggerTurn` on reconnect/reload (#1352), enforced
  per-session keying for cross-extension `globalThis` bridges (#1346), and scanned recent
  uncompacted sessions in `session_search` (#1347).
- Included compact open-task summary in `TaskUpdate` and `TaskBulkUpdate` tool responses (#1345).
- Completed 9 architecture-deepening module consolidations across `pi-orchestrator-config`:
  settings store (`project-settings.ts`, #1365), startup model/thinking restore (`session-restore.ts`,
  #1366), unified cross-extension `session-bridge.ts` (#1369), unified `memory-store.ts` (#1370),
  shared `daemon-manager.ts` + `pidiff/lockfile.ts` (#1371), `pidiff-ui` `DiffSessionController`
  (#1372), `pidash` `discord-session-routing.ts` (#1377), `orchestrator` `bash-policy.ts` (#1378),
  and COMS `ComsPeerRuntime` + `ComsRegistry` (#1379).
- Documented cross-extension lifecycle hook ordering (#1344) and trimmed `AGENTS.md` to navigation
  pointers with review-only `CODING_STANDARDS.md` (#1349).

## [5.0.0] - 2026-11-22

- **BREAKING CHANGE:** Removed `acpx-provider` and `cli-provider` extensions, shared runtime provider
  driver infrastructure, CLI specialist symlinking, settings keys, and related dead async dispatch code
  (#1328).
- Added bounded `MALFORMED_RESPONSE` auto-recovery (`MAX_CONSECUTIVE_MALFORMED_RETRIES = 2`) with
  per-session COMS deferral coordination and retry-budget restoration (#1334).
- Added amber `⏸` paused and mixed cron status indicators across the TUI status bar, `/status`, and
  PiDash `InfoBar`, and removed `N/M reads` clutter from the Trail footer (#1330).
- Preserved active `ask_user` / `extension_ui_request` prompts in PiDash across session switches,
  browser reloads, and Pi-to-daemon reconnects, with authoritative `ui-dismiss` state sync (#1332).
- Added cached worktree visibility to the status bar (`[wt]` / `4a-worktrees`), `/status`, and
  `/worktree` interactive overlay + `list`/`prune` subcommands with clickable PR links (#1323).
- Added collapse/expand widget toggles (`Alt+T`, `Alt+C`, `Alt+W`) with persistent headers and
  configurable shortcuts across `tasks` and `coms` widgets (#1327).
- Improved `ask_user` and `ui-bridge` TUI UX with a shared bounded question viewport, `tab`/`alt+p`
  chat peek toggle, on-demand option filter, multi-line `Editor`, strict `Esc` cancel, and Pi `1.6.0`
  `Container` caching (#1320).
- Fixed COMS inbound FIFO drain under `followUp` starvation by delivering each inbound response
  directly at `turn_end` (#1322).
- Raised minimum Pi version floor to `1.6.0`, bumped `undici` to `>=8.12.4`, and aligned
  `readonly string[]` render types (#1321).
- Applied codebase-wide performance optimizations across orchestrator, memory, review-learning,
  subagents, COMS, pitasks, providers, pidash/pidiff, and shared hot paths (#1216, #1217, #1220,
  #1222, #1223, #1302, #1303, #1305, #1306, #1309, #1310, #1311).

## [4.34.3] - 2026-11-19

- Simplified skill adoption and maintenance to use Pi's built-in `pi.getCommands()` registry
  (`source === "skill"`, excluding shipped package skills via `origin === "package"`, `node_modules/`, or
  package-alias targets), removed all `write`/`edit`/`bash` skill blocking guards, and preserved
  auto-adoption on new `.pi/skills/<name>/SKILL.md` writes, mid-turn failure nudges, provenance, and
  turn-end notices (#1156).

## [4.34.2] - 2026-11-18

- Adopted (`skill-maintenance: auto`) owned project skills now have no bash or write limitations: helper
  scripts (such as `release-publish/publish-release.sh`), `$()` command wrappers, `chmod`, and shell
  writes run freely when every skill mention resolves inside adopted owned skills, while unmarked project
  skills, `.agents/skills/`, user-global skills, package skills, symlink escapes, bare root mentions,
  `cd` escapes, variable/glob targets, `ln`, and mixed commands remain strictly guarded (#1153).

## [4.34.1] - 2026-11-18

- Brand-new project skills under `.pi/skills/<name>/SKILL.md` are now auto-adopted by default on `write`
  (`skill-maintenance: auto` and the maintenance instruction are stamped automatically via `stampSkill`),
  while existing unmarked skills, unreadable existing files (`lstatSync` non-`ENOENT`), symlinks,
  `.agents/skills/`, user-global, and package skills remain blocked (#1148).
- Fixed literal `" + trailerName + "` / `" + fileMessage + "` JavaScript concatenation in
  `handleCommitTrailer` refusal hints and POSIX single-quoted the suggested redirect file path (#1146).
- `commitMessageSpecs` and `cwdAt` now follow `git` global options (`-C`, `-c`, `--no-pager`), `env -C` /
  `--chdir`, and clustered `-aF` / `-am` flags, inspect every commit segment using its last `-F`, block
  opaque `-F` operands (expansions, redirects, line continuations) and same-command overwrites on both
  resolved and relative paths, and strip unquoted `#` shell comments before fallback checks (#1139).
- Shell syntax checks (`bash -n`, `sh -n`, `dash -n`, `zsh -n`, `--noexec`) are now allowed on any skill
  script when invoked via a bare or realpath-verified shell binary with no value-taking option, `+` flags,
  or `-c` (#1141).
- Standalone single-segment data heredocs (`cat`/`printf`/`echo`/`tee` outside subshells, with no outer
  substitutions, no `<<<` here-strings, and targets outside skills) now have their bodies blanked before
  skill-path analysis so prose mentioning a skill path is not blocked (#1142).

## [4.34.0] - 2026-11-17

- An option prompt can be answered in words. In Discord an `ask_user` with options showed a select menu and
  nothing else, even though the answer path already accepted a typed custom answer — the free-text modal was
  reached only when a question had no options at all. An option prompt now returns two action rows, the menu
  and a `✎ Type answer` button that opens the same modal, because Discord forbids mixing a select with buttons
  in one row (#1134).
- A typed modal answer is literal. The answer path that parses chat replies (`1` = first option, `cancel` =
  cancel) no longer applies to a modal submission, so what the user types is the answer — `1` is the string
  `1` and `cancel` is text. Messages typed into the channel keep the parsing, which is what makes them
  convenient (#1134).
- Free text is offered only where it can be accepted. An approval's bridged validation ignores an answer that
  is not one of the offered options, so giving every select prompt a modal made a custom answer report
  "Answer sent." while the approval kept waiting. Prompts now carry `freeText`, set only by `ask_user`, and
  the modal row exists only for those. A prompt with more options than Discord's 25-item menu shows the first
  25 entries — a menu value is an index into the original list, so the mapping stays correct — rather than
  falling back to a modal that cannot be honoured (#1134).
- The discuss-first row is gone. `ask_user` no longer offers a `Discuss with AI first` option, and the
  `allowDiscuss` parameter, the `__discuss__` sentinel and the guidance that told the model to expect it are
  removed; a caller that still passes that label gets it back as an ordinary option (#1134).
- The prompt-row logic moved to a pure `buildPromptControls` with the discord.js builders injected, so the
  rows are asserted without a Discord client. The component logic previously had no tests at all, which is how
  the TUI/Discord asymmetry survived (#1134).

## [4.33.0] - 2026-11-17

- Sync subagents are visible. A sync run is a real child process, but the footer, `/async-status` and pidash
  only ever knew about async jobs, so "how many agents are running" was answerable only by scrolling. A
  process-local registry now records each sync run from `runSingleAgent` and clears it in a `finally`, the
  footer reports both modes (`⏳ agents: 2 (2 sync)`, unchanged `⏳ async: N` when nothing is sync), the
  overlay lists sync rows marked `sync` and stops them by run id, and each run writes a session-scoped
  `sync-runs/<id>/status.json` in the layout the overlay already reads. A stop from the overlay returns a
  failed result instead of throwing, so a parallel batch keeps its completed siblings (#1121).
- A stopped round stays honest. A parent abort now wins over an earlier overlay stop instead of being
  swallowed as an ordinary failure, a user-stopped runaway no longer feeds the sync overrun penalty that
  would reject the next call, and success requires the child's stop reason — a zero-exit child reporting
  `error` is not described as complete. `status.json` is written with `flag: "wx"` after unlinking, so a
  hostile checkout cannot pre-place a symlink and have run metadata overwrite another file, and a
  symlinked run directory is refused (#1121).
- The skill shell guard stops refusing commands it can prove. A `cd` blocked the whole command merely by
  appearing, even when its target was this project and every relative path resolved to the same absolute
  file; a `cd` is now pinned only when it is the single first segment with a literal absolute target and
  no variable expansion can move the path, and `timeout` is unwrapped so a bounded helper run is
  classified by its real verb. `$PWD` references, quoted or escaped `cd`, a symlinked target and a
  relative `..` reference are all still refused, because in each the shell's target differs from the
  classified one (#1122).
- A home-relative path is no longer "unresolvable". The navigation gate resolved search operands with
  `path.resolve`, which leaves `~` literal, so `~/.ssh/config` became `<checkout>/~/.ssh/config`, the
  realpath threw, and the gate blocked an ordinary command — while the same command against `/etc/hosts`
  was allowed. Tildes are now expanded only when the shell would expand them: exactly `~` and `~/…`, never
  inside quotes, never when the command assigns `HOME`, and never for `~user` (#1128).

## [4.32.0] - 2026-11-16

- A task carries an `assignee`: `user` or `llm`. A user-assigned task cannot be started or completed
  by an agent — including by reassigning and changing status in one call — and the owner closes it in
  `/tasks`, where the completion note is recorded and delivered without automatic retries (#1090).
- Every `/tasks` write action is multi-select, and the overlay can add or edit a task and pause an
  active cron. A stored pause is honoured before dispatch, not after, and a transient store read error
  no longer discards a durable schedule (#1087).
- `/tasks start` and `/tasks done` exist as subcommands, so the two hot actions no longer need the
  overlay (#1082).
- Coms peers are navigable: a drilldown shows a peer's sessions and open work, a selection survives a
  round trip, and an ambiguity is refused instead of guessed (#1084).
- The user can message a peer: `/coms tell <peer> <message>` and the `m` composer stamp
  `origin: "user"` through a bridge that tool calls cannot reach, so no `coms_send` can claim human
  authorship (#1077).
- Skill maintenance replaces the skill review agent: a marked project skill (`skill-maintenance:
  auto`) that fails steers the turn once, every allowed write is recorded in
  `.pi/data/skill-review.jsonl`, and the shell may run skill scripts but never write skill files
  (#1073, #1074, #1103).
- A dangerous command can be allowed for this session, and the approval prompt explains why each
  pattern fired (#1073).
- Async results are delivered per agent as each finishes, kept across reloads, and a late result no
  longer writes review state or double-counts a retry; a recovered chain stops instead of resuming on
  stale routing (#1110).
- Owner tasks are refused for agents across the two-step peer bypass, peer outcomes are stripped, and
  filtered task views stay usable (#1107).
- Task telemetry is bridged across extension instances instead of living in one module copy (#1102).
- Trailers are injected into piped commits, including `tee` stages and compound spans, with skipped
  operands logged instead of silently dropped (#1101).
- The task widget follows the store it was meant to: symlink hops and missing ancestors are resolved,
  a corrupt file is preserved rather than overwritten, and the poll is capped (#1097).
- Reload handshakes are trustworthy: a reused PID is detected by start token, a child session cannot
  delete a deploy handshake, a non-watcher process never touches the files, and a corrupt pending file
  is quarantined with retry backoff instead of blocking the queue (#1091, #1092).
- Settings come from one file: only `pi-config-settings.json` is read, a legacy `.jsonc` is migrated,
  a vanished legacy file counts as migrated, and a repo-shipped symlinked settings dir is refused
  (#1086, #1088).
- Resolved third-party review findings stop re-raising: suppression age is resolved with `git log` as
  an argv list and a literal pathspec, and an older published CLI fails open (#1085).
- An async job records the task store path it will write, resolved from the project directory, so a
  worktree job lands in the store its parent reads (#1080, #1026).
- Discord answers the question that was asked: a channel's own target outranks the watch, a thread
  stays on its own session, a DM cancel is session-agnostic, every refused inbound message is logged
  at warn, and routine refusals are throttled at info (#1075).
- pidiff's `cn` import is relative, so the tests project cannot type-check it against pidash's helper
  (#1094).
- The release workflow runs the working-tree `myk-pi-tools`, while every other prompt invokes
  `uvx myk-pi-tools@latest` and drops the install precheck — a published build cannot plan its own
  successor (#1029).
- The test tree is type-checked: a `tsconfig.tests.json` project joins `npm run typecheck`, the
  overlay harness is typed instead of `any`, and four shared fakes replace hand-rolled mocks (#1094).

## [4.31.1] - 2026-11-10

- A killed peer now shuts down before its supervisor exits: `stop()` ends stdin deliberately, sends
  SIGTERM, waits for the child to exit and escalates to SIGKILL only after a bounded timeout
  (`PI_COMS_STOP_TIMEOUT_MS`, default 5s). The record carries `stoppedAt` and `exitedAt`, so a peer can
  no longer leave a ghost registry entry or a stale socket behind.
- A peer that ignores SIGTERM is killed and recorded as `forced: true`, instead of looking like a clean
  stop.
- An invalid `PI_COMS_STOP_TIMEOUT_MS` (empty, NaN, zero, negative) no longer fires the escalation
  immediately and cuts the peer's cleanup short — it means the 5s default.
- A replacement peer's record survives: the exiting supervisor rewrites the record only when it still
  belongs to it, so a peer restarted under the same name and project is not erased.

## [4.31.0] - 2026-11-10

- Peer listings are scoped to the caller's project: a peer in another project cannot be addressed from
  here, so `coms_peers` and `/coms list` show only this one. `project:"*"` / `--all` widen to the
  machine, kill-all follows the same scope, and a scope that cannot be determined refuses instead of
  signalling every project.
- `coms_peer_spawn` exists: an agent can create a peer itself — a supervised `pi --coms` process with
  its own session, addressable by name, registering in about 20-30s. Creation used to require a human
  to run a script path documented in a rules file.
- The peer supervisor ships in the npm tarball and is resolved relative to the extension, so spawning
  works from an installed copy instead of only from a checkout.
- A peer under a configured `coms_dir` is killable: the configured directory reaches the supervisor, so
  its ownership record lands where the wrapper reads.
- "Every project" has one definition, consulted by the kill plan, its ambiguity guard, the list and the
  kill: a wildcard kill with an ambiguous name refuses instead of stopping two peers.
- Refusals are traceable and safe: spawn and kill decisions log their scope and reason, project names
  that cannot exist as a directory (dots-only, `CON`, `NUL`, `:`) are refused up front, and an async
  launch error can no longer crash the session.

## [4.30.0] - 2026-11-09

- Coms can be started by an agent (`coms_start`), not only by a slash command, and peers run as
  supervised `pi --coms` processes with their own sessions: spawn, list every peer on the machine,
  and stop one or all. Only supervised peers are killable — never your own session or another human's.
- The peer detail view says who created a peer and through which entry point (`coms_start`,
  `/coms start`, `pi --coms`), preferring the supervisor's record; peers predating the field read
  `unknown` rather than being guessed.
- A Discord question reaches you even when its session is not the one you watch: it gets its own
  thread and the answer never moves your watch. Thread, then DM, then channel.
- The Trail gate judges a search with no path argument by its base directory, which it previously
  skipped: `cd /other/repo && rg pattern` is exempt again while `rg pattern /other/repo` stays gated.
  Flag values, quoted patterns, `&&` conditions, pipelines and `git -C` are parsed by the shared
  splitter instead of a private one.
- Coms no longer answers "already active" without a socket: a stale claim is verified, the old server
  shut down, and a fresh peer started. Activation, peer provenance and kill scope are all decided in
  tested pure functions.

## [4.29.1] - 2026-11-08

- A surviving `setTimeout` can no longer exit pi: the spawn-exit timer emitted `subagents:*` on the
  extension instance replaced by `/reload`, whose `emit` throws `assertActive` inside a timer
  callback. `emitIfLive` swallows exactly that throw (warn, with the job id) and every emit in
  async-agents goes through it.
- A child that fails around a reload is recorded instead of vanishing from the task list: recording
  no longer depends on a live ctx, only delivery does, and the decision lives in a tested pure
  function.
- A skipped emit is reported as lost at warn with its job id, a live listener's exception is logged
  as an error rather than blamed on staleness, and a missing emitter reports "not delivered".

## [4.29.0] - 2026-11-07

- Every review round records WHAT it reviews: a `ReviewSubject` (`pr` with repo and head, `issue`,
  `local` commit, `plan` file, or `other`) is required by `addReviewerPending`, so a round can no
  longer count for nothing. The counter resets per subject, `/review-status` prints the subject, and
  the status line reads `Review cycle 3 — PR #1056 @ 0fd58c45 — 2 findings`.
- The cycle cap belongs to one loop: an exhausted `review_loop_max_cycles` no longer licenses
  commits for a different commit, and only a `pr`/`local` subject whose head matches `HEAD` can
  exhaust it at all.
- PR identity survives escaping, transient failures and branch switches: the PR comes from the
  shared cached lookup in `git-helpers` (no private `gh` wrapper, no synchronous network wait in
  dispatch), parsed from JSON instead of a jq filter, cached per branch, and the subject carries the
  local head so unpushed commits start a new loop.
- A reviewer joining a pending round for another plan or commit replaces the stored subject instead
  of inheriting it.

## [4.28.1] - 2026-11-07

- The Trail gate forces again. The runtime prefixes shell commands with `rtk`, so no search was
  classified and searches of mapped code ran unguarded; `rtk` is handled by the shared command-word
  parser instead of a private wrapper list.
- The gate honours where a search really runs: `cd`, repeated `git -C`, symlinked directory hops,
  and a failed or backgrounded `cd` all keep it closed. A redirect no longer counts as an operand,
  and a quoted `'<'` stays a pattern.
- Gitignored scratch and other trees are no longer gated: a search of `.pi/tmp`, build output, a
  sibling checkout, or a directory the map holds nothing beneath is exempt, decided by the map
  rather than `.gitignore`. The checkout root, mapped directories, indexed files and ancestors
  (`..`, `/`) still gate.

## [4.28.0] - 2026-11-07

- Settings backups are scoped to a TUI visit: `/pi-config-settings` takes one restore point per
  session instead of one per changed value, so the state you opened the overlay with survives a
  burst of edits. Writes outside the TUI (allowlist approval, browser save) still back up per
  action, and a snapshot left by a crashed visit is promoted rather than overwritten.
- The backup lock is a single `O_EXCL` file: a dead owner's lock is taken over atomically, an
  orphaned lock clears inside the same save, and a save that genuinely cannot take the lock still
  refuses instead of shifting the chain and losing another process's restore point.
- `bash -n file` no longer asks for approval — a pure syntax check runs nothing. Expansions,
  backticks, process substitution, `+` options, `--`, `-c`, quotes and backslashes still ask.
- `rm -rf` on a literal path inside the project `.pi/tmp` or `~/.pi/tmp` skips approval, with the
  exemption logged as a statement hash. The operand must name the scratch both as written and as
  resolved; `..`, backslashes, globs, quoting, subshells and `sudo` all still ask.
- A missing `HOME` no longer makes the dangerous-command gate throw instead of deciding.

## [4.27.0] - 2026-11-07

- Settings writes keep a configurable history: the previous file is copied to `.bak.1` before every
  write, older copies rotate up to `settings_backup_count` (default 5, range 0-20,
  `PI_SETTINGS_BACKUP_COUNT`), and lowering the count prunes the extra copies. A write whose backup
  cannot be made is refused rather than proceeding without a fallback.
- A settings file that does not parse is never replaced: the save is refused
  (`SettingsFileCorruptError`) and the file is left byte-identical, so a hand-repairable file cannot
  be emptied by generated content.
- Test processes can no longer write real settings: under `node:test`, writes outside the temp tree
  are refused, checked against the **real** path so a symlinked `.pi` cannot reach a real project.
- An unscoped `tool_name bash` memory rule is refused at write time and ignored at load time, so a
  memory entry can neither block every command nor append a banner to every result. "always
  ask_user before X" is promoted as an ordering verifier instead of a blanket warning.
- Log fallbacks stay inside the project: `.pi/tmp/pi-logs` is tried before the home copy, and a
  vanished working directory no longer throws while the fallback list is built.
- The qodo-review prompt writes its context under `.pi/tmp`, not `/tmp`.

## [4.26.1] - 2026-11-06

- The tmp sweep carries no hardcoded control-file name list: it asks
  `daemon-manager.isLiveLegacyDaemonFile()`, which owns the two legacy names, so a future daemon
  writing to `.pi/run` can never require the sweep to be edited. A legacy `pidiff.port`/`pidiff.pid`
  is kept only while its recorded PID is alive (`EPERM` counts as alive — another user's running
  process), and a dead daemon's leftovers plus every `reload.*` marker are swept like any other
  entry. Deleting a live daemon's lockfiles would make the next connect() spawn a duplicate on its
  port.
- A control file can no longer block or exhaust a session: `readLockfile` accepts only regular
  files, so a project FIFO at `pidiff.port`/`pidiff.pid` is ignored, and the pid read is capped at
  64 bytes so an oversized file is rejected without being read.

## [4.26.0] - 2026-11-06

- Async `chain` mode: steps run in sequence and each step's result is substituted into `{previous}`,
  with per-step `taskId`/`cwd`, the step position in the status line and result header, a durable
  `chain.json` for reload reporting, and stop-on-failure. `onComplete` receives `{ text, isError }` and
  fires exactly once, so a retried reconciliation pass cannot spawn the next step twice.
- A tool call pi rejects for invalid arguments now forces a retry. Such a call skips `tool_call` and
  `tool_result`, so nothing told the model its action never ran and a turn could end silently. The guard
  matches pi's own rejection preamble, keeps only the parameter diagnostics (argument values can hold
  credentials and the system note is a provenance-marked channel), and names the likely mistake.
- The UI bridge degrade path honours an approval again: without `ctx.ui.custom`, `confirm` returned a
  boolean while the wrapper compared `"__confirmed__"`, so every prompt in that runtime cancelled.

## [4.25.0] - 2026-11-06

- `.pi/tmp` is cleaned at session start: above `project_tmp_max_size` (default `2G`), entries older than
  `project_tmp_retention_days` (default 7 days) are deleted oldest-first until the tree fits, and `0`
  disables it entirely. The sweep lock lives in `.pi/run` rather than in the directory being swept, a run
  that cannot take the lock deletes nothing, an entry replaced mid-scan is skipped, and oneshot sessions
  skip the whole thing. A bad size value deletes nothing rather than falling back to a deleting default.
- Daemon control files moved to `.pi/run` — `pidiff.pid`, `pidiff.port`, and the `reload.flag` /
  `reload.done` / `reload.pending` handshake. Readers fall back to `.pi/tmp` and `reload.done` is mirrored
  back, so a daemon started before the upgrade is still found instead of a second one spawning on its
  port. **The migration release needs exactly one manual `/reload`**: a session whose watcher was loaded
  before the move cannot observe the new flag path. The old temp-dir reload files stay protected until no
  pre-upgrade daemon remains.
- The pending-task reminder keys on how long a task has actually been pending rather than on the first
  60-second tick, so it no longer fires about a minute after creation. It measures the oldest active task,
  treats an undated task as old so a fresh sibling cannot mask it, and covers `agentBusy` in tests.
- `reviews fetch` approves on a clean findings catalog at the PR head instead of requiring a `completed`
  Qodo session, so a legitimately skipped auto-run can approve. A run that is still in progress never does.
  `reason` reports `no_findings`, `open_findings`, `not_at_head`, or `all_resolved` instead of always
  claiming `all_resolved`, and the review-loop exit names which reviewer actually approved — a CodeRabbit
  approval is no longer reported as Qodo's.

## [4.24.2] - 2026-11-04

- Async work is tracked even when an agent starts it: the task trigger now covers work set in
  motion by an async result, and `taskId: "-1"` is restricted to a single read-only check in
  every place that taught the old habit.
- Task-id validation actually runs. `pitasks` exports the store as a live binding that the
  subagent tool used to snapshot before it was assigned, so an unknown id was accepted; the
  store is now published on a symbol bridge and read at access time. Verified live: unknown
  ids rejected, a real id and the read-only sentinel accepted.
- Machine-generated notices declare their provenance: follow-ups are prefixed
  "[system message — not written by the user]", so a guard rail cannot be read as user input.
- Board updates are success-gated — a failed agent keeps its task open — and reconciling the
  board before new dispatch is mandatory. Status reports derive from `TaskList`.

## [4.24.1] - 2026-11-03

- Dreaming no longer stores re-derivable changelog: `[done]` takes non-derivable outcomes only (conclusions, measurements, root causes) and reorganizing prunes PR/version/ticket
  history, so `completions` shrinks instead of rotating changelog for changelog. A live run took this project's topic from 18 entries to 2, keeping the cost baseline and the
  self-reload finding.
- Learned memory now survives maintenance: anything a dream deletes that is pinned, enforced, or review-distilled is restored when it finishes, and a topic file it deleted is
  rebuilt. A deliberate removal is respected because removals are recorded as tombstones rather than inferred from score state — the inference inverted whenever the scheduled
  rebuild ran mid-dream.
- `completions` is capped at 6,000 characters through per-topic caps, applied by both write paths. The cap is never satisfied by deleting memory: an over-cap topic is reported and
  left intact.

## [4.24.0] - 2026-11-03

- `/pr-review` asks how to decide after the findings table — `Post all`, `Skip all`, or
  `Decide one by one` — instead of one bulk answer for everything.
- Deciding one by one gives each finding its own dialog (post, skip, skip with reason, more
  context, stop), captures the skip reason at decision time, keeps author questions on their
  Approve / Edit / Skip path, and stores a reason even for a bare skip.
- Every `ask_user` prompt offers "💬 Discuss with AI first", which returns a sentinel meaning
  "talk about this decision first" rather than an answer; a caller that passes that row itself
  gets one row, and `allowDiscuss: false` removes it.
- Docs: the `ask_user` reference covers `allowDiscuss` and the sentinel; the workflow page
  documents the mode choice and the real turn cost.

## [4.23.0] - 2026-11-02

- Minimum pi version raised to 1.5.0 — the extension floor, the sidecar floor, and every manifest move together.
- Interactive dialogs (ask_user and the pidash bridge) now report "blocked on user input" while they wait, so terminals that track program status show pi as waiting instead of busy.
- This changelog ships with the package and pi reads it after `pi update --extensions`, so an update now tells you what changed.
- The `subagent` tool keeps its `agentScope` values as a real enum after pi 1.5.0 changed how `StringEnum` types itself, so the parameter stays validated and documented.
- Release workflow keeps this changelog current on every bump, and a changelog-only change now marks the package as affected.
- Docs: MCP OAuth client registration (`auto` / `dcr` / `cimd`), `PI_SELF_UPDATE_COMMAND` for wrapper installs, and the billed-vs-estimated cost contract.

## [4.22.4] - 2026-11-02

- Minimum pi version raised to 1.5.0 (extension and sidecar floors, manifests).
- Sidecar reports cost billed by the provider instead of only estimated cost.
- Status reporting for interactive dialogs blocked waiting on user input.
