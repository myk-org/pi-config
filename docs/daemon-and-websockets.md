# Daemon & Websocket Networking

Background daemons and WebSockets keep your terminal session, browser dashboard, and long-running agents in sync without blocking your chat. Understanding this networking model helps when ports collide, a dashboard looks empty after a refresh, or an async agent keeps running after a crash.

## The Big Picture

Two complementary servers handle real-time UI and IPC. They share the same WebSocket patterns but differ in scope and how they pick ports.

| Component | Scope | Port | What users see |
|-----------|-------|------|----------------|
| **pidash** | Shared across all `pi` sessions on the machine | Fixed (default `19190`, overridable) | Global web dashboard — sessions, prompts, async status |
| **pidiff** | One instance per project working directory | Free port chosen at start | Project diff viewer with review comments |
| **statuspage** | Shared multi-repo Hub (or single-repo) | Fixed (default `47145`, overridable) | Loopback SSE PR & work Status Page with 2-layer readiness gates |

| Layer | Role | Typical state |
|-------|------|----------------|
| **Interactive `pi` client** | Starts/stops daemons, forwards session events over WebSocket | In-memory per terminal |
| **Daemon HTTP + WebSocket server** | Aggregates clients, serves UI, health checks | Background Node process |
| **Browser UI** | Subscribes to the daemon for live updates | React app talking to `/ws/browser` |

**Typical connect flow:**

1. You start `pi` (or run `/pidash start` / `/pidiff start`).
2. The extension checks whether a healthy daemon already answers `/api/health`.
3. If not, it spawns the server script and waits until health checks succeed.
4. The terminal connects on `/ws/pi` and begins forwarding session events.
5. The browser connects on `/ws/browser`, receives a single canonical `session_snapshot` for the watched session, and then continues on the live event stream. Background agent and cron status arrive on a separate `/ws/async` socket.

> **Tip:** Check daemon health with `/pidash status` or `/pidiff status`. See [Using the Web Dashboard](using-the-web-dashboard.html) for day-to-day UI usage.

## Key Concepts

### Shared dashboard vs per-project diff server

**pidash** listens on a configured bind address and port (`pidash_bind`, default `127.0.0.1`, global-only, env `PI_PIDASH_BIND`; `pidash_port`, default `19190`, env `PI_PIDASH_PORT`). Every project session can attach to the same daemon, so one browser window can switch across terminals. When `pidash_bind` is configured non-loopback (for example `0.0.0.0`, `::`, or a concrete LAN/Tailscale/VPN interface IP), browser UI/WebSocket clients and read-only `GET /api/*` requests reaching that bind are accepted via anti-DNS-rebinding `Host` and same-origin `Origin` validation without artificial RFC 1918 scoping, while destructive worktree commands, `settings-set` mutations, and supervised-peer watching remain strictly loopback-only (and `/ws/async` restricts upgrades to host-local clients via `isLocalHostClient`). Cross-daemon links from PiDash to Status Page and PiDiff rewrite loopback hosts to the browser's current `window.location.hostname` (bracketed for IPv6) so LAN/Tailscale/phone clicks work seamlessly. Rootless Podman COMS peers reach the host `pidash` daemon over a per-container `0700`/`0600` host-supervisor Unix-domain-socket bridge (`/opt/pidash-bridge/bridge.sock`, `PI_PIDASH_BRIDGE_SOCK`, proxied to container-local `127.0.0.1:$PI_PIDASH_PORT`) that forwards only `GET /api/health` and `GET /ws/pi` (rejecting `/ws/async`, `/ws/browser`, and `/api/*` with `403`), injects host-verified `X-Pi-Pidash-Bridge-Container` / `X-Pi-Pidash-Bridge-Workspace` headers so containers cannot hijack host sessions or downgrade supervised/localhost-only classification, and resolves `resolveLocalProbeHost(pidash_bind)` + `pidash_port` dynamically per connection so peers stay connected across any `pidash_bind` address and survive live rebinds without container restarts. Logs for spawn failures live under `~/.pi/pidash-server.log`.

**pidiff** binds a configured address (`pidiff_bind`, default `127.0.0.1`, global-only, env `PI_PIDIFF_BIND`, CLI `--bind`) on a free local port probed on that bind address for the current project and records that port (and PID when known) under the project’s `.pi/run/` directory as `pidiff.port` / `pidiff.pid` (with `.pi/tmp` read as a legacy fallback). That avoids collisions when several projects run diffs at once. When configured non-loopback, read-only diff UI/WebSocket clients reaching that bind are accepted via same-origin validation while `/ws/pi` (workspace registration and the host-side Podman bridge) and `publish-review` remain strictly host-local-only (`isLocalHostClient`). The host-side Podman bridge (`/run/pi-pidiff/s`, `PI_PIDIFF_BRIDGE_SOCK`) resolves `resolveLocalProbeHost(pidiff_bind)` and the live `pidiff.port` lockfile dynamically per connection, surviving live `pidiff_bind` rebinds without restarting the container. A concurrent-spawn guard uses a separate `pidiff.spawning` lock, cleared after `pidiff_stale_lock_timeout_ms` (default `60000`). Linked worktrees belonging to the same git repository and host-verified rootless Podman sandbox clones (`~/.pi/sandboxes/<container>/workspace` whose host-owned sibling `source.json` outside the `:rw` mount resolves to a checkout of the same repository) can register against the main checkout's running `pidiff` hub; unrelated repositories and symlink/traversal escapes remain rejected. Active Podman sandbox workspaces appear alongside linked worktrees with a `🐳` badge and peer/branch label, diff both uncommitted changes and branch commits against the default base branch, and honor `?session=...&worktree=...&branch=...` deep-link query parameters on load (before falling back to `localStorage`). In the UI, Refresh reloads in place and is disabled while the WebSocket is down; nested `.gitignore` files do not skip top-level directories, and the host's global gitignore (`core.excludesfile`, `$XDG_CONFIG_HOME/git/ignore`, or `~/.config/git/ignore`) is passed via `-c core.excludesFile=<path>` while keeping `GIT_CONFIG_GLOBAL=/dev/null` and `GIT_CONFIG_NOSYSTEM=1` isolation intact (handled by `scripts/pidiff-git-diff.ts` and `scripts/pidiff-git-ignore.ts`).

**statuspage** listens on `statuspage_bind` (default `127.0.0.1`, global-only, env `PI_STATUSPAGE_BIND`, CLI `--bind`) and `statuspage_port` (default `47145`, env `PI_STATUSPAGE_PORT`), writes `~/.pi/statuspage-server.lock`, and serves `GET /api/health` (including `auto_refresh` metadata: `enabled`, `interval_minutes`, `running`, `last_run_at`, `next_run_at`, `last_error`), `GET /api/usage?period=all|today|7d|30d&from=YYYY-MM-DD&to=YYYY-MM-DD` (backed by the incremental SQLite session usage indexer `~/.pi/statuspage/usage.db` scanning both `~/.pi/agent/sessions/*/*.jsonl` and rootless Podman sandbox peer sessions under `~/.pi/sandboxes/*/agent-dir/sessions/*/*.jsonl` with unified `peer:<cname>` label fallback and `kind = "peer"` source breakdown for both native and Podman peers, host-only `sandbox-meta.json` / `~/.pi/coms/peers/*.json` project attribution, and historical retention after sandbox cleanup, returning `date_range` and sorted `active_days` for the interactive calendar picker), `GET /repos.json`, `GET /status.json`, `GET /events` (SSE, including `auto_refresh` live updates), `POST /refresh`, `POST /api/repos`, and `DELETE /api/repos/<slug>` in Hub mode. A zero-LLM background daemon thread runs periodic refreshes every `statuspage_refresh_interval_minutes` (default `10`, `0` disables, global-only, env `PI_STATUSPAGE_REFRESH_INTERVAL_MINUTES`, CLI `--refresh-interval-minutes`): it polls `os.stat()` `(mtime_ns, size, inode)` on `~/.pi/pi-config-settings.json` / `.jsonc` (zero file reads when unchanged) so interval changes hot-reload in-place with zero daemon restart (`10 -> 0` disables immediately, `0 -> N` arms immediately, and shortening an interval runs immediately if overdue) and notify open tabs via SSE (`Auto: 10m` / `Auto: off` badge next to Refresh). Each tick syncs `usage.db` and regenerates every registered repo behind the same single-flight lock as manual `POST /refresh` with per-repo error isolation. Hub registration (`POST /api/repos`, `--register`) requires an existing directory inside a git repository (rejecting missing or non-git paths with HTTP `400`), session auto-registration skips non-git directories and OS temp directories (`os.tmpdir()` / `/tmp`) while keeping `/statuspage` usable for opening the hub root, deleted or non-git entries in `~/.pi/statuspage/repos.json` are pruned automatically on startup and `GET /repos.json`, and hub sidebar rows expose a hover/focus `×` remove action with inline `Remove?` confirmation calling `DELETE /api/repos/<slug>` (syncing open tabs via SSE without affecting Usage scanning). Request admission follows `statuspage_bind` uniformly across all routes (`GET`, `POST`, and `DELETE`): when bound to loopback, all requests enforce loopback client, `Host`, and `Origin` checks; when configured non-loopback, all routes accept clients reaching that bind while enforcing anti-DNS-rebinding IP/localhost `Host` validation and strict same-origin `Origin` checks (blocking loopback `Origin` from non-loopback clients and foreign `Origin` headers). Cross-daemon links in Status Page (`#pidash-link`, COMS peer links, and PiDiff `diff` pills) rewrite loopback hosts to `window.location.hostname` (bracketed for IPv6). Logs live under `~/.pi/statuspage-server.log`.

All three first-party web UIs (`pidash`, `pidiff`, and `statuspage`) share one canonical dark palette from `extensions/shared/ui/theme-tokens.css` (imported by `pidash-ui` and `pidiff-ui`, and inlined into self-contained `statuspage` HTML via `__SHARED_THEME_CSS__`). Each UI ships a cohesive dark-theme SVG favicon (`extensions/pidash/pidash-ui/public/favicon.svg`, `extensions/pidiff/pidiff-ui/public/favicon.svg`, and an inline SVG data URI on `statuspage` that dynamically shows a `#3fb950` top-right green dot whenever any repo in the hub — or the current repo in single-repo mode — has `ready_for_user >= 1`), and all three servers answer `GET /favicon.ico` cleanly (`200 image/svg+xml` or `204`, never `404` or SPA HTML fallback).

> **Note:** Toggle any daemon with `pidash_enable`, `pidiff_enable`, or `statuspage_enable` (or their env vars). See [Configuration & Settings](configuration.html).

### Health checks, heartbeats, and reconnect

Clients probe `http://127.0.0.1:<port>/api/health` before trusting a daemon. WebSocket connections use ping/pong heartbeats; a missed pong forces reconnect. A periodic reconnect poller also re-attaches sessions that started before the daemon was ready.

On the server side, the pidash daemon maintains an incrementally updated, bounded `SessionViewState` per Pi session (committed messages trimmed at message boundaries, in-flight thinking/assistant/tool/async progress, active model, token usage, streaming and queue status, available commands, and open `pendingUiRequests`). When a browser watches a session or reconnects, the daemon sends one `{ type: "session_snapshot", ... }` frame instead of streaming thousands of raw delta events. The browser hydrates messages, live streaming refs, status indicators, and active `ask_user` prompts in a single pass, then applies subsequent live deltas directly on top of the hydrated state. `session_snapshot` resets cleanly on `replay_start` and `session_switch`. Background worker updates on `/ws/async` are restricted to loopback upgrades, validated against active sessions, and bounded per worker so active async cards stay within memory limits.

### Async agent isolation

Long-running specialist work can spawn a detached child `pi` process with `PI_SUBAGENT_CHILD=1`. That flag tells extensions to skip UI mounts and other parent-only behavior so background work does not steal focus from your editor or chat.

Each job keeps status, prompts, and output under a unique directory in the project’s `.pi/tmp/` tree (named from the agent and a unique suffix). Results surface back to the parent session when the job finishes. For spawning, monitoring, and killing these jobs, see [Running Background Agents and Scheduled Tasks](async-agents-and-cron.html).

### Event bridge to the browser

Token streams and tool activity originate inside the `pi` session. Extensions forward those events over the daemon WebSocket so the React UI can update live. The daemon also exposes session lists and other small HTTP APIs for the UI — the hot path for streaming remains WebSockets, not REST polling.

### Read-only `/api/*` JSON surface

In addition to `GET /api/health` and `GET /api/sessions`, `pidash` exposes 15 read-only HTTP JSON endpoints (`scripts/pidash-api.ts`) so external scripts, status bars (Waybar, `statuspage.py`), and monitoring tools can query live `pi-config` runtime state without scraping internal `.pi/` files:

| Endpoint | Query parameters | Summary |
|----------|------------------|---------|
| `GET /api/peers` | `project=<slug\|*>`, `format=array` | Live COMS peer counts (`total`, `busy`, `idle`) and per-peer metadata (`name`, `project`, `busy`, `contextUsedPct`, `queueDepth`, `workload`, `cwd`, `model`, `purpose`, `pid`, `hostPid`, `container`, `sandbox`, `supervised`, `alive`, `startedAt`, `heartbeatAt`). Pass `format=array` for the legacy bare-array shape. |
| `GET /api/worktrees` | `cwd=<repo>` | Git worktree count, `ghostDirCount`, and per-worktree branch/head/dirty/changedFiles/main/active COMS peers |
| `GET /api/tasks` | `cwd=<repo>`, `session=<id>`, `assignee=<user\|llm\|all>` | Open/pending/in-progress/completed/`userPending` (`[you]`) task counts and summary rows |
| `GET /api/agents` | `session=<id>`, `cwd=<repo>` | Live running async/sync subagents tracked on `/ws/async` (`id`, `name`, `agent`, `mode`, `status`, `elapsedMs`, `currentTool`, `cwd`, `taskId`), live read-only attached `subagentSessions` (`subagentChild`, `subagentAgent`, `subagentName`, `parentSessionId`, `projectRoot`, `projectSlug`), plus `available` discovered agent definitions (`name`, `description`, `tools`, `source`) across package, user, and project layers |
| `GET /api/crons` | `cwd=<repo>` | Active and paused durable scheduled crons (`id`, `description`, `intervalSeconds`, `persist`, `paused`, `quietOnNoop`, `lastOutcome`, `lastRunAt`) |
| `GET /api/settings` | `cwd=<repo>`, `category=<cat>`, `only_overrides=true` | Per-scope `effective`/`project`/`env`/`global`/`default`/`source` (`P > E > G > D`, with default-matching global values reported as `D` and omitted when `only_overrides=true`)/`global_only`/`terminal_only` breakdown with secret keys masked and inline credentials redacted |
| `GET /api/memory` | `cwd=<repo>` | Topic count, token budget `%`, last dream watermark timestamp, auto-dream config, and pending promotions count |
| `GET /api/review` | `cwd=<repo>` | Review loop state (`enabled`, `status` `clean`/`findings`/`needed`, `lastReviewedSha`, `cycle`, `findingsCount`) |
| `GET /api/trail` | `cwd=<repo>`, `session=<id>` | Trail index status (`indexed`/`stale`/`missing`), file/node counts, and session token savings |
| `GET /api/skills` | `cwd=<repo>` | Loaded skills plus adopted (`skill-maintenance: auto`) vs unmarked adoptable lists |
| `GET /api/daemons` | `cwd=<repo>` | Health, ports, effective `bind` addresses, URLs, and Status Page `autoRefresh` status (`enabled`, `intervalMinutes`, `running`, `lastRunAt`, `nextRunAt`, `lastError`) for `pidash`, `pidiff`, `statuspage`, and `pi-sidecar` (when active) |
| `GET /api/security` | `cwd=<repo>` | Read-only policy posture counts/flags only (`secret_obfuscation`, `untrusted_tool_fencing`, `restricted_folders`, `tool_permissions`, `turn_snapshots`, `advisor`; never secret values or paths) |
| `GET /api/version` | — | Installed `pi`, `MIN_PI_VERSION`, `pi-orchestrator-config`, `myk-pi-tools`, and Node versions |
| `GET /api/status` | `cwd=<repo>`, `project=<slug\|*>` | Combined JSON snapshot aggregating sessions (including live `sessionCostUsd`, `sessionUsageTotals`, `sessions.activeCostUsd`, and `subagentChild` metadata/count) and all 13 domains in one request |
| `GET /api/usage` | `period=all\|today\|7d\|30d`, `from=YYYY-MM-DD`, `to=YYYY-MM-DD`, `active_days_project=<key>`, `active_days_session=<key\|id>` | Read-only Pi token & cost usage totals (including host and Podman sandbox peer sessions attributed to the real host repository), `date_range`, sorted `active_days` (optionally scoped to a project/session), per-model, per-source (`kinds`), per-project (worktrees collapsed), and per-session breakdown from `~/.pi/statuspage/usage.db` (fail-closed `400` on invalid dates or `from > to`; graceful empty payload if uninitialized) |
| `GET /api/podman-build-status` | — | Current rootless Podman peer image pre-warm build status |

**Security guarantees:**

- Honors `pidash_bind` (default `127.0.0.1`): when bound loopback, requests from non-loopback addresses, non-loopback `Host` headers (DNS rebinding), or non-loopback `Origin` headers receive HTTP `403`. When `pidash_bind` is configured non-loopback, read-only `GET /api/*` accepts clients reaching that bind while still rejecting DNS-rebound `Host` headers and cross-origin `Origin` headers with HTTP `403`.
- Non-`GET` methods (including `OPTIONS`) receive HTTP `405` (`Allow: GET`).
- Responses set `Cache-Control: no-store` and restrict CORS `Access-Control-Allow-Origin` to loopback or allowed same-origin requests.
- Strictly read-only: SQLite databases are opened with `{ readOnly: true }`, missing `.pi/` state directories are never created, legacy files are never migrated, and raw `auth.json`, HMAC keys, `secrets.jsonc`, private transcripts/tool outputs, raw cron prompts, and any LLM/MCP/network side effects are excluded.

Side-panel parity commands (`tasks-list`, `worktrees-list`, `worktrees-detail`, `worktrees-prune`, `worktrees-remove`, `coms-peers`, `memory-status`, `mcp-list`, `settings-get`/`settings-set`) route through `pidash-command` frames to the watched session. Worktree operations in `extensions/pidash/browser-ops.ts` reuse `extensions/orchestrator/worktree.ts` and `worktree-helpers.ts` directly (single source of truth for dirty counts, active COMS peer detection, open GitHub PR links, `git status --short` details, `git worktree prune -v`, and server-side guarded removal). The daemon verifies watched-session targeting for worktree commands, restricts destructive worktree mutations (`worktrees-prune`, `worktrees-remove`) to loopback clients, and fans out minimal repository-scoped `worktrees-changed` invalidation notices (including from TUI `orchestrator:worktrees-changed`) so browsers watching the same repository refetch their own view without broadcasting paths or metadata across projects.

## How it Affects the User

- **Refresh without losing context:** Closing the laptop or reloading the dashboard reconnects to the pidash daemon and restores the session from a single `session_snapshot` frame, including in-flight streams and open interactive prompts.
- **Multiple terminals, one dashboard:** Several `pi` sessions can share pidash; the UI lists them so you can jump between projects.
- **Project-local diffs:** Opening pidiff in repo A does not collide with repo B, because each project owns its lockfiles and port under `.pi/run/`.
- **Files appear under `.pi/tmp/`:** Expect job folders, result JSON, and debug logs there, plus pidiff lockfiles under `.pi/run/`. They are project-scoped working state, not source code — keep `.pi/` out of git (the installer can configure this; see [Installation & Quickstart](quickstart.html)).
- **Graceful degradation:** If a daemon cannot start (port busy, slow first compile, firewall), the terminal session keeps working; real-time dashboard features simply stay disconnected until `/pidash start` or `/pidiff start` succeeds.

> **Note:** Interactive TUI sessions connect to and auto-spawn `pidash` and `pidiff`. Supervised headless COMS RPC peers (`PI_COMS_SUPERVISED_PEER=1`) attach (without auto-spawning) to an already-running `pidash` daemon for Coms sidebar visibility on a slower 60s git-status cadence (skipping periodic worktree scans), with snapshot watching and browser control restricted to localhost clients, and also attach (without auto-spawning) to the repository's running `pidiff` server via the shared repo root lockfile so PiDash exposes a direct `diff` deep-link to each peer's worktree and branch. Live subagent children (`PI_SUBAGENT_CHILD=1`, including `Dream` and all `fireAndForget` workers; `PI_PIDASH_DISABLE=1` remains available as an explicit env opt-out) attach read-only (without auto-spawning) to an already-running `pidash` daemon, register with `subagentChild`, `subagentAgent`, `subagentName`, `parentSessionId`, `projectRoot`, and `projectSlug` so they nest under their spawning main session or supervised peer — or fall back cleanly to their owning project group when parent-disconnected or running from a worktree or Podman sandbox workspace — never forward UI/Discord prompts or accept browser mutations, and auto-remove on disconnect without entering Archived; subagent children never connect to `pidiff`. Unsupervised RPC (`pi-sidecar`) and non-subagent `print`/`json` sessions do not connect to either daemon.

## Related Pages

- [Using the Web Dashboard](using-the-web-dashboard.html) — Start, stop, and use pidash / pidiff day to day.
- [Configuration & Settings](configuration.html) — `pidash_port`, enable flags, and related env vars.
- [Running Background Agents and Scheduled Tasks](async-agents-and-cron.html) — Spawn, monitor, and kill async agents that use this IPC path.
- [Discord Bot Notifications](discord-bot.html)
- [Inter-Agent Communication Network](inter-agent-communication.html)
- [Installation & Quickstart](quickstart.html) — First-time install and daemon startup.
