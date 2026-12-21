# Inter-Agent Communication Network

`pi-config` includes a peer-to-peer inter-agent messaging system so multiple Pi sessions can discover each other, exchange prompts, and hand work back and forth without leaving the terminal. Interactive TUI sessions auto-register on COMS by default (`coms_auto_start: true`), making cross-repo sessions discoverable immediately without launching `pi --coms` or calling `coms_start` first.

## The Big Picture

`coms` routes inter-agent messaging, peer presence, queue management, graceful shutdown, and confirmation forwarding exclusively through the shared `pi-ws-server` control-plane hub (`scripts/ws-hub/coms-handler.ts`) — for both native host sessions and rootless Podman containers (over `host.containers.internal` with per-peer minted bearer tokens, with zero UDS socket mounts or per-project disk registry files). If `pi-ws-server` is stopped, COMS tools fail closed and prompt you to run `/pi-ws start`.

| Aspect | How it works |
| :--- | :--- |
| Transport | `pi-ws-server` WebSocket RPC (`ws-hub://<session-id>`) with disk-backed durable priority-FIFO queue & idempotent `msg_id` dedup (`~/.pi/coms/ws-hub-queue.json`) |
| Registry | Live peer cards in `pi-ws-server` (`GET /api/coms/peers` / `coms.peers` RPC) |
| Heartbeat | Every 30 seconds |
| Inactivity timeout | `coms_timeout_ms`, default 30 minutes |
| Max relay hops | `coms_max_hops`, default 5 |

### Main Components

| Component | What it does | User-visible effect |
| :--- | :--- | :--- |
| Launcher wrapper | Registers a session with its name, purpose, model, color, and cwd | Each session appears as a named peer |
| Live hub registry | Tracks connected peers in `pi-ws-server`, grouped by project | Peers from other repos stay invisible |
| Pool widget | Renders connected peers, queue depth, context usage, and active workload | You can see who is online, busy, and how much work each peer is carrying |
| Messaging tools | `coms_peers`, `coms_send`, `coms_broadcast`, `coms_history`, `coms_get` | Agents can discover peers, delegate work, and inspect message state |
| Queue and task tools | `coms_queue_*` and `coms_task_*` | Queued messages and delegated tasks can be inspected and edited |

### Message Flow

1. A session connects to `pi-ws-server` (`/ws/peer`) and registers its peer card via `coms.register`.
2. It sends periodic heartbeats (`coms.heartbeat`) with live workload and queue state.
3. Another session calls `coms_send` with a target peer name and a prompt.
4. `pi-ws-server` delivers the prompt to the target via `coms.deliver` RPC, or buffers it durably in `~/.pi/coms/ws-hub-queue.json` if the target is temporarily offline (and the target queues it in FIFO/priority order if mid-turn).
5. The receiving session gets the prompt as a follow-up turn in Pi.
6. The receiver answers normally in chat.
7. The extension captures that final assistant reply and sends it back through `pi-ws-server` (`coms.reply` RPC).
8. The original sender receives the result as a follow-up message automatically.

> **Tip:** In normal use, you send with `coms_send`, then end the turn. You do not need a polling loop unless you explicitly want a non-blocking status check with `coms_get`.

## Key Concepts

### Project-Scoped Peer Discovery

`coms` isolates peers by project namespace. If you do not pass `--project`, the wrapper derives one from the current working directory, so sessions in different repos do not accidentally see each other.

That is why the pool only shows peers from the same project group by default. The effect for users is simple: start multiple Pi sessions in one repo, and they naturally discover one another. Use `coms_peers` with `project: "*"` to see across all projects (and `include_explicit: true` to reveal `--explicit` peers).

### Named Identities & Interactive Auto-Start

Each session registers with a peer identity: name, purpose, model, color, and cwd. The wrapper uses `--cname` for peer naming so it does not conflict with Pi's own `--name` behavior; passing `--name` is rejected with a "use --cname instead of --name" error.

Interactive TUI sessions (`ctx.mode === "tui"` and `ctx.hasUI === true`) auto-register on COMS when `coms_auto_start` is `true` (default; override via `PI_COMS_AUTO_START=0` or `/pi-config-settings` under `Coms`):

- **Default name and collision suffixing:** Uses the sanitized basename of `cwd` (for example `pi-config` or `rootcoz`), suffixing `-2`, `-3`, … only when a different live peer in the same project already holds that name. Stale dead registry entries do not cause suffixing.
- **Session transitions (`/new`, `/resume`, `/fork`):** Re-registers cleanly on `session_start` for `startup`, `new`, `resume`, and `fork` after ensuring the prior session's `pi-ws-server` registration has finished tearing down so `/new` keeps `<repo>` instead of self-colliding to `<repo>-2`.
- **Stopping and `/reload`:** Calling `coms_stop` tears down the peer and persists stopped state (`active: false`) in session history so `/reload`, `/resume`, and `/fork` keep COMS stopped instead of re-starting it. Disabling `coms_auto_start` (`false` or `PI_COMS_AUTO_START=0`) also stops an auto-registered session on `/reload`.
- **Skipped environments:** Never auto-starts for subagents (`PI_SUBAGENT_CHILD=1`), supervised headless RPC peers (`PI_COMS_SUPERVISED_PEER=1`), oneshot invocations (`pi -p` / `--mode json`), non-TUI modes, or sessions already started via `pi --coms`.

This is what makes peer lists readable instead of showing only opaque session IDs. A user can target `planner`, `worker`, or another named peer directly rather than guessing which terminal to message.

### Heartbeats and Presence

Every connected session sends heartbeat updates every 30 seconds. Those updates include context-window usage, queue depth, optional task summary data, and a `workload` block: how many async agents, open tasks, and scheduled crons the peer itself is running.

### Peer Workload

Each peer reports its **own** active work: async agents that are *running* (a queued job is waiting, not in flight), tasks that are not completed, and crons this replica actually runs (`leader !== false`) — session crons included, which is why the peer self-reports instead of a scanner reading files.

The pool widget and peer list append `⏳2 ☰5 ⏰1` — running agents, **open** tasks, active crons, in that order — showing only non-zero counts. `☰` means open tasks including in-progress: the count is work still outstanding, so `✓` (done) never appears, and `◻`/`◼` are row glyphs inside `/tasks` only, never an aggregate. A peer that reports no workload field renders `unknown`, never `0`: absence is not idleness.

Every peer-supplied string is sanitized before rendering — name, purpose, subject, cwd, endpoint, task ids and states: escape sequences and control characters are stripped, whitespace collapsed, and each field capped (purpose/subject/cwd 120, id/state 40, endpoint 80). A peer cannot move the viewer's cursor, clear its screen, or forge a prompt, and sanitization is render-only: a peer is still addressed by its raw name.

Selecting a peer in the `/coms` peer overlay opens a navigable drilldown: a `peer info` row first (name, project, cwd, purpose, creator, endpoint, heartbeat, state and the workload line — the registry fields the peer list already holds), then a list of that peer's sections with their counts (`async agents (3)`, `tasks (5)`, `crons (1)`), and Enter on a section
opens the same overlay `/async`, `/tasks` and `/cron` use, fed by that peer's answer —
agent identity and elapsed time, task rows in the exact format `/tasks` renders, and cron schedules.
Esc walks back one level (section → sections → peer list) and lands on the row you came from, not on the first one. The drilldown is **read-only**: acting on
another session's tasks or crons would need a remote command protocol, and a key that silently does
nothing is worse than no key, so the section footers say so. The peer answers over `pi-ws-server` (`coms.describe` RPC)
from its own memory, with a projected payload (no job output, no worker directories); nothing scans
another process's files.

Three answers are kept apart:
- the peer answered with work → the sections it reported; a section trimmed by the 50-row cap ends with `… N more`, so a truncated list never looks complete
- the peer answered with nothing active → `workload  none active`
- no usable answer → `unknown`, with the reason kept distinct: `(not reported)` for a peer with no workload support, `(no reply within 2s)` for silence or a dead connection, `(malformed reply)` for a reply that could not be parsed, `(reply too large)` beyond the 1 MiB cap, and `(error: <code>)` when the peer rejected the request or failed internally — a local code such as `internal-error`, never the peer's own error text

A browser-sent `/tasks` returns the task rows as text; the workload suffix and the drilldown overlay are terminal-only.

Presence is tied directly to each peer's live WebSocket connection on `pi-ws-server`: when a peer disconnects or calls `coms.unregister`, the hub removes its live peer card immediately and broadcasts `coms.peer.left`. Timestamp staleness alone never prunes a connected peer, which keeps laptop suspend/resume from wiping out live peers.

For users, that turns into a live presence model:
- a peer in the list is actively connected to `pi-ws-server` and reachable
- a peer missing from the list disconnected or never registered in this project

The pool widget and peer list output reflect that, so you can avoid delegating work to a dead or overloaded session.

### Automatic Reply Capture

Inbound messages are delivered into Pi as follow-up turns. The important rule is that the receiver should answer normally in chat, because the extension captures that reply automatically and returns it to the sender.

If a user message lands in the same turn as an inbound peer message, the reply cannot be attributed. Pi re-injects the inbound message for a clean dedicated turn, up to two times, before giving up and erroring back to the sender.

> **Warning:** Do not use `coms_send` to reply to an inbound `coms` message. That starts a brand-new outbound conversation and can create a ping-pong loop.

This behavior matters because it keeps the experience conversational. To the user, cross-session messaging feels like asking a peer for help and getting a normal reply back in the same session.

### Headless Supervised Peers and `ask_user`

Supervised peers spawned via `coms-peer-supervisor.mjs` run headlessly (`pi --mode rpc`) with `PI_COMS_SUPERVISED_PEER=1` set only on the child process environment. Because no interactive TUI is attached:

- `ask_user` is not registered on supervised peers (so neither the tool nor its prompt guidelines appear), and `ask_user` execution is also blocked as defense in depth for any non-TUI session (`!hasInteractiveTui(ctx)`: `ctx.mode !== "tui"`, `!ctx.hasUI`, `PI_COMS_SUPERVISED_PEER=1`, or `PI_SUBAGENT_CHILD=1`) without calling `terminalNotify` or emitting `pidash:ui-request`.
- **No blocking UI or Discord prompts in non-TUI sessions:** Pi `--mode rpc` sets `ctx.hasUI = true` even when no terminal is attached. All interactive prompt sites (`ui-bridge`, `enforcement` dangerous-command / restricted-folder / `tool_permissions` gates, `subagent` project-local agent confirmation, `settings_set`, TUI overlays, and `pidash:ui-request` forwarding) gate on the shared `hasInteractiveTui(ctx)` helper (`extensions/shared/live-ctx.ts`, re-exported from `extensions/shared/ui-bridge.ts`). Non-TUI and headless sessions fail closed immediately with an error (or plain-text output for read-only overlays) instead of hanging on a prompt or forwarding approval requests to PiDash/Discord, while all security enforcement rules stay active.
- Headless and supervised peers receive explicit guidance in their coms welcome message and `before_agent_start` system prompt section to route questions, decisions, clarifications, and approvals to the main LLM or requesting peer via `coms_send` (or in their reply to an inbound message).
- Interactive TUI sessions (`ctx.mode === "tui"`, `PI_COMS_SUPERVISED_PEER` unset) — including the main LLM session that spawns COMS peers — keep `ask_user` fully enabled.
- **Fast, bounded idle task reminders:** When `PI_COMS_SUPERVISED_PEER=1` and task reminders are enabled (`task_reminder_enabled` or `task_stale_in_progress_enabled`), `pitasks` nudges an idle peer (settled run, `0` running/queued async agents for the current session) that still has unblocked non-user `in_progress` or `pending` tasks after `task_headless_idle_reminder_minutes` (default `2`, range `1`-`30`, env `PI_TASK_HEADLESS_IDLE_REMINDER_MINUTES`), submitted with `deliverAs: "followUp"`. Backoff follows `1x -> 2.5x -> 5x` (default `2m -> 5m -> 10m`) and caps at 3 consecutive nudges (replacing the unbounded 10m/30m timers on supervised peers so an externally blocked peer stops burning tokens, falling back only on unexpected error); any real non-reminder turn or open-task structural state change resets the backoff counter (token telemetry writes and completed-task GC do not). Interactive TUI sessions retain the 10m pending / 30m stale thresholds unchanged.
- **Explicit peer & session reload (`coms_peer_reload` / `/reload-peers`):** Reload one peer (`name`), all connected peers (`all: true`), or also interactive sessions (`include_sessions: true`) over `pi-ws-server` (`session.reload` RPC, excluding the caller session by default). Busy targets queue the reload until idle unless `force: true`. Interactive TUI sessions reload in-process via `/ws-reload` (`ctx.reload()`, zero disk flag file); supervised native and Podman peers exit with code `75` so `scripts/coms-peer-supervisor.mjs` restarts them with `--continue` (re-running `prepareSandboxAgentDir` on Podman peers so freshly deployed host extensions take effect while preserving the sandbox workspace). Also available from PiDash (`ComsPanel` and `SessionSidebar`) and `POST /api/reload`.
- **Graceful RPC shutdown (`ctx.shutdown()`):** Stopping a supervised peer via `coms_peer_kill`, `/coms` (`x`/`X`), PiDash, or `SIGTERM` to `scripts/coms-peer-supervisor.mjs` first sends an authenticated shutdown request through `pi-ws-server` (`POST /api/coms/shutdown` → `coms.shutdown` RPC). Each supervisor generates a per-launch `PI_COMS_INSTANCE_ID` (recorded as `instance_id` on the peer's hub card so an exiting supervisor never targets a replacement peer) and an in-memory-only `PI_COMS_SHUTDOWN_TOKEN` passed strictly via child env (never written to disk). Both `pi-ws-server` and supervised RPC peers (`PI_COMS_SUPERVISED_PEER=1`, `ctx.mode === "rpc"`) verify `shutdown_token` in constant time before acknowledging (unauthenticated requests and interactive TUI sessions are rejected), flush acknowledgments for both primary and duplicate concurrent requests cleanly, persist `piSessionId` for `/coms` revive, run `cleanShutdown()`, and invoke Pi 1.7.0 `ctx.shutdown()`. Idle RPC peers run all `session_shutdown` hooks (closing SQLite databases and tearing down WebSocket bridges) and exit with code `0`. If a busy or wedged peer does not exit within the bounded grace window (60% of `PI_COMS_STOP_TIMEOUT_MS`, capped at `3000ms`), the supervisor escalates to `SIGTERM` → `SIGKILL` (or `podman stop` → `podman rm -f` for Podman peers) and revokes any minted Podman bearer token before exiting.

### Structured Task Delegation

`coms_send` supports a `tasks` array alongside the prompt. Each task object has a `subject` and a `description`, and is shown to the receiving peer as structured work items instead of a loose prose blob.

`coms_tasks_create`, `coms_task_list`, `coms_task_get`, `coms_task_update`, and `coms_task_delete` operate directly on the
peer's advertised `TaskStore` file (resolved from the peer's `pi_session_id`, `PI_TASKS`, or `PI_TASK_SCOPE`, never its
`coms_session_id`). `coms_tasks_create` verifies that created tasks are visible through the read path before reporting
success, and fails explicitly if the peer has no addressable task store.

### Push-Wake on Stalled or Crashed Peers and Reminder Suppression

While delegated same-project COMS peers are actively working (`busy`, `workload.agents > 0`, or `queue_depth > 0`), the
COMS runtime publishes a live `hasBusyComsPeers` predicate on the per-session bridge so `pitasks` suppresses interactive
stale `in_progress` and pending-only reminders instead of waking the parent session for false alarms. Instead, the parent
session stays asleep until a genuine state transition occurs:

- **Debounced stalled-idle wake:** If a peer holding unfinished (`pending` or `in_progress`) tasks assigned by this
  session stays truly idle (`!busy`, `0` running async agents, `queue_depth === 0`) for 60 seconds without sending a
  COMS reply or inbound message, COMS fires one `{ deliverAs: "followUp", triggerTurn: true }` wake-up reporting the
  peer name and unfinished task count. Unfinished task counts come exclusively from `pi-ws-server` (`task.list` RPC
  and same-project `task.changed` snapshots, with zero local-disk `tasks-*.json` fallback), so stall detection works
  identically for native host, Podman sandbox, and remote-machine peers. The timer cancels immediately if the peer
  becomes busy, spawns async agents, receives queued work, replies, completes its tasks, or disconnects, and fires at
  most once per idle episode until the peer becomes active again.
- **Unexpected `Peer left` wake:** When a peer disconnects unexpectedly (not stopped via this session's `coms_peer_kill`
  and not during local shutdown) while unfinished tasks assigned by this session remain in the last `pi-ws-server`
  snapshot, `Peer left` is delivered with `{ deliverAs: "followUp", triggerTurn: true }` and the unfinished task count
  so the parent session can recover immediately. Explicit `coms_peer_kill` stops and clean completions stay silent
  (`triggerTurn: false`).

This makes delegation clearer and easier to track when the receiving session uses the task system. For users, it means you can send a prompt plus a checklist, not just a paragraph.

### Hidden vs Discoverable Peers

Peers launched with `--explicit` stay off the default discovery list. They still exist, but they are meant to be contacted intentionally rather than advertised broadly.

This is useful when a helper session should not clutter the shared pool. Users see a cleaner peer list by default, while advanced workflows can still reveal explicit peers when needed.

### On-Disk Layout and Cleanup

COMS keeps live peer presence, spawn-slot reservations, slot waitlists, per-project autostart leases, and supervised peer lifecycle/revive metadata in `pi-ws-server` (zero `~/.pi/coms/peers/` cross-session disk IPC or `fs.watch` watchers). Only durable hub state, reload handoff queues, and audit history live under `~/.pi/coms/` (overridable with `coms_dir` / `PI_COMS_DIR`):

- `ws-hub-queue.json` — durable priority-FIFO queue, reply queue, idempotent `msg_id` deduplication log, and persisted supervised-peer revive records managed exclusively by `pi-ws-server` (`0o600`)
- `reload-queues/<project>/<session-id>.json` — transient `0o600` handoff file written only during `/reload` to preserve queued and undelivered inbound messages across the reload boundary (atomically consumed on reload startup; cleaned up with a `session_closed` error on TTL expiry, explicit `coms_stop`, or process exit)
- `history.jsonl` — size-rotated local audit log of COMS prompts, steers, and replies

Directory creation is restricted to the owner (`0o700`). There are no per-peer Unix domain `.sock` files, per-project `agents/*.json` files, or `~/.pi/coms/peers/` `.slot-*`/`.waiter-*`/`.autostart-*`/`<cname>@<project>.json` coordination files (`npm run check:arch` enforces this mechanically).

> **Note:** Local sessions connect to `pi-ws-server` over loopback; Podman containers and remote hosts authenticate with scoped bearer tokens minted via `pi-ws-server`. See [Daemon & Websocket Networking](daemon-and-websockets.html).

### Queueing and Hop Limits

Queueing prevents dropped messages when a peer is busy, while hop limits stop agents from forwarding work forever. The hop ceiling is the `coms_max_hops` setting (`PI_COMS_MAX_HOPS`, integer, default `5`, range 1–50).

For users, that shows up as more predictable behavior:
- busy peers do not lose messages
- queued and undelivered inbound messages survive `/reload` (manual or via `.pi/run/reload.flag`) in FIFO and priority order so waiting senders still receive their final replies; explicit `coms_stop` and real process shutdown still reply `session_closed`
- if an active turn aborts before Pi delivers a queued `followUp` inbound, the receiver re-injects once (or fails with `aborted` and drains the next FIFO item) instead of leaving `processingInbound` wedged at idle
- runaway agent-to-agent loops stop instead of spiraling forever
- queue depth is visible in pool output and peer listings, and can be managed from `/coms` (`q` opens the local inbound queue with `Space` multi-select `x` kill) or via `coms_local_queue`

### Queue Recovery

Queue recovery uses a two-step preview flow: call `coms_queue_inspect` to obtain a 5-minute owner-bound `preview_id`,
then pass that `preview_id` to `coms_queue_clear` or `coms_queue_delete` (never `clearPrevious`). RPC providers retain
at most 20 previews and perform atomic snapshot clears via `clearQueueIfSnapshot`.

## Steering a Busy Peer

`coms_send` accepts `steer: true` to inject a message into a peer's in-flight turn instead of queueing it behind the current work. A steer is a course correction: the peer is working from a now-invalid assumption, materially new information arrived, or you need it to stop or deprioritize. The steer is acknowledged but never answered separately — its effect shows up in the reply to the message that started the peer's turn.

Use steers sparingly. They are capped at 5 per turn on the receiver (excess steers fall back to the normal queue) so a buggy sender loop cannot flood one turn's context. Never steer an idle peer (use a normal send), multi-part briefs, or anything that needs its own receipt. A steer is acknowledged but never separately answered; if the receiver cannot inject it (idle, cap reached, injection failure), the message is queued normally and answered like any other prompt.

## Broadcasting to Multiple Peers

`coms_broadcast(targets, prompt)` sends the same prompt to several peers at once and returns a per-peer send report — `msg_id` per peer, or the per-peer error. Partial failures are reported, never swallowed, and each peer's reply auto-delivers as its own followUp message. `targets: ["*"]` expands to every peer in your project (explicit peers are excluded unless named by name). Prefer `coms_broadcast` over looping `coms_send` when several peers must receive the same instruction or question.

## Peer Status: Busy and Progress

Peer cards, pool headers, `/coms`, `coms_peers`, PiDash (`ComsPanel` and `SessionSidebar`), and `GET /api/peers` count a peer as busy (`⚙busy` / `busy`) whenever it is executing an active turn OR has running async subagents (`workload.agents > 0`), alongside queue depth and context usage. Pending tasks (`workload.tasks`) and scheduled crons (`workload.crons`) alone do not mark a peer busy, and the raw turn-active `busy` flag on the wire/registry stays `false` while waiting on async subagents so inbound COMS messages can still be delivered normally. While a peer is processing your prompt it also sends a progress signal roughly every 60 seconds — the signal annotates the pending reply in your session (it never resolves it), so long-running work does not look like radio silence.

## Priority Messages

`coms_send` and `coms_broadcast` accept `priority: true` to jump the receiver's queued message backlog. This affects delivery order only — it never interrupts an in-flight turn (use steer for that). Reserve it for urgent messages, for example "stop — the build is broken", that must not wait behind long-running queued work.

## Messaging a Peer as the User

In `/coms`, `m` opens a one-line composer for the **selection** — every peer ticked with `Space`, or the focused peer when nothing is ticked — and sends the same text to each one with `origin: "user"`, so the receiver reads it as a human's words rather than another model's. Delivery is synchronous and counted: you get one line, `sent 3 peers`, or `sent 2 of 3 · failed 1: beta (<reason>)`, and peers that left between selecting and sending are named rather than silently skipped (`nothing sent`, with the missing names and recovery instructions). A failure — no such peer, peer offline, coms stopped — is never reported as sent.

Ticks survive drilldowns, cancelled composers, and blank input. A nonempty send attempt clears them, including when some or all deliveries fail, so a later `x` acts on the focused peer unless you select peers again. Ticks and restored focus identify the peer's session endpoint, so a replacement using the same name does not inherit them. The composer carries that endpoint through command delivery and refuses a changed recipient instead of sending to the replacement. If every selected peer has gone, no composer or send attempt occurs and ticks remain; close with Esc and reopen `/coms` to reset them. Successful single-peer sends also show one counted result, `sent 1 peer`.

Only the command layer can claim human authorship. The `m` composer sets `origin: "user"` through
`ComsPeerRuntime.sendAsUser()`, and `resolvePromptOrigin` accepts a literal `true` only. `coms_send`, `coms_broadcast`, and the `tasks` path always send `origin: "peer"`, their schemas have no `origin` parameter, and a spoofed value in tool input is ignored — an agent's own tool calls cannot manufacture an approval it did not get, and that is the whole guarantee. On the receiving side the inbound header and its machine-readable prefix say `USER (a human)`, and `coms_history` marks the record `(USER)`: that marker is display only and unauthenticated, because any connected peer session can assert `origin: "user"`. Verifying authorship would need signed identities, which coms does not have.

## Message History

Every prompt and reply — in both directions, steers included — is appended to a local JSONL trail at `~/.pi/coms/history.jsonl` (fail-soft: delivery never waits on history; the file is size-rotated so it stays bounded). The `coms_history` tool queries it by peer, direction, `msg_id`, time range (`since`), or status substring, and returns the most recent matching records. By default it shows only the current session's traffic; `all_sessions: true` shows the whole machine's trail. Use it to answer "what did I send this peer and what came back?" when debugging multi-agent workflows.

## How It Affects the User

The internals mostly stay out of your way, but they explain several behaviors you will notice in daily use.

| What you see | What is happening underneath |
| :--- | :--- |
| A live peer pool appears in the TUI | The session registered its live peer card on `pi-ws-server` |
| A reply shows up later without polling | The receiver's normal assistant reply was captured and sent back via `pi-ws-server` (`coms.reply`) |
| A peer disappeared from the list | Its WebSocket connection to `pi-ws-server` closed or it unregistered |
| A delegated task arrives with structure | The sender included `tasks`, and the receiver rendered them as assigned work |
| `/coms` shows a different set of peers | You pressed `f` to toggle `this project` / `all projects` |
| A peer shows `⚙busy` | It is executing an active turn or has running async subagents (`workload.agents > 0`) |
| A pending reply shows a progress note | The peer sent a progress signal (~60s interval) while still working |
| An inbound says `(from the USER)` | A human sent it with the `m` composer in `/coms`. The marker is display only and unauthenticated — any local process can assert it |
| COMS messages appear as 1 compact line (`📡 ← peer: summary  (ctrl+o to expand)` or `📡 + peer joined`) | Custom TUI message renderers collapse `coms-inbound`, `coms-response`, `coms-peer-joined`, and `coms-peer-left` to one line by default; press `Ctrl+O` to expand the full header and body (the LLM still receives the full `content`) |

A few practical implications are worth remembering:

- Start sessions with `--cname` so peers are addressable by a readable name instead of a session id.
- The pool is project-scoped, so open every coordinating session in the same repository.
- `--explicit` keeps a helper session out of the default discovery list without making it unreachable.

### Reviving Stopped Supervised Peers & Live Activity Log

Supervised peers persist launch and shutdown metadata (including `cname`, `project`, `cwd`, `purpose`, `provider`, `model`, `container`, and `piSessionId` when available) to `pi-ws-server` (`POST /api/coms/supervision` / `coms.supervision.set_session`), which survives hub restarts in `ws-hub-queue.json`. Recently stopped supervised peers remain visible in the `/coms` Roster (`○ stopped`):

- Press `r` on a stopped peer (or a multi-selection containing stopped peers) to respawn it through `scripts/coms-peer-supervisor.mjs` with its prior identity, working directory, purpose, requested `--provider`/`--model`, and `--session` resume when recorded, honoring the user's current global `coms_peer_sandbox` setting (`"off"` or `"podman"`). Pressing `r` on a live peer displays an inline notice without spawning a duplicate.
- Press `2` to switch from `[1] Roster` to `[2] Activity` for a unified chronological stream of peer lifecycle events, COMS message traffic (`history.jsonl`), and delivery errors. Inside Activity view, `f` cycles filters (`All | Errors | Tools | Messages`), `/` searches text inline, `Space` toggles auto-follow (manual scrolling pauses follow), `Enter` jumps straight to that peer's drilldown/detail view, and `1` returns to the Roster.

### Per-Peer Model & Provider Selection (`coms_peer_spawn(model=...)`)

`coms_peer_spawn` accepts an optional `model` parameter (`"provider/model-id"` or bare `"model-id"`; call `list_models` to discover available pairs) to launch a supervised peer on a specific model without mutating `.pi/settings.json` or host `settings.json`:

- **Pre-spawn registry validation:** `coms_peer_spawn` validates `model` against `ctx.modelRegistry` before spawning. A bare `"model-id"` inherits the caller's active provider when available, otherwise resolves a unique available match; unknown, unavailable, or ambiguous models fail fast.
- **Native and Podman parity:** `scripts/coms-peer-supervisor.mjs` persists `provider`/`model` in `pi-ws-server` supervision state, passes `--provider`/`--model` directly to `pi --mode rpc` for native peers, and injects validated `PI_PEER_PROVIDER`/`PI_PEER_MODEL` into Podman containers (`scripts/podman-peer-image.mjs` + `scripts/podman-peer-entrypoint.sh`), where Pi's startup restore skips overriding explicit CLI `--provider`/`--model`.
- **Clean downstream propagation:** `scrubPeerEnv()` strips `PI_MODEL`, `PI_PROVIDER`, and `PI_PRIMARY_MODEL` so the spawning parent's model env vars never leak into the peer's commit trailers or child subagents; `/coms` revive preserves the peer's recorded `provider`/`model`; and `spawnAsyncAgent()` falls back omitted `parentModelId`/`parentProvider` to the peer's active `liveCtx.model` (while explicit overrides, `agent_overrides`, `agent_model`, and `internal_operations_model` continue to win).
- **Visibility:** Live peers publish their active `provider` and `model` in registry entries, `/coms` detail view, PiDash `ComsPanel`, and `GET /api/peers` (which exposes `provider`, `model`, `requestedProvider`, and `requestedModel`).

### Rootless Podman Peer Sandbox (Opt-In)

Supervised COMS peers run as native host processes by default (`coms_peer_sandbox: "off"`). Set `coms_peer_sandbox: "podman"` in global settings (`PI_COMS_PEER_SANDBOX=podman`) to isolate peers inside rootless Podman containers:

- **User-settings sole authority & fail-closed enforcement:** `coms_peer_spawn` does not expose a `sandbox` parameter — the user's global `coms_peer_sandbox` setting (`"off"` or `"podman"`, changed only via `/pi-config-settings` or `PI_COMS_PEER_SANDBOX`) is the sole authority for both `coms_peer_spawn` and `/coms` revive (any caller-supplied `sandbox` field is ignored). When `coms_peer_sandbox: "podman"` is active, Podman unavailability or image build errors fail closed with zero silent native fallback.

- **3-layer cached image (`Containerfile.peer` + `scripts/podman-peer-image.mjs`):**
  - **Layer 1:** pinned `BASE_IMAGE` (`registry.fedoraproject.org/fedora:45` by default; floating `:latest` is rejected) plus system deps, Chromium libs, and uid/gid `1000` user `peer`.
  - **Layer 2:** `scripts/install.py --all` with `/opt/node_modules` moved in the same `RUN` layer (rebuilds only when `scripts/install.py` changes).
  - **Layer 3:** `--build-arg PI_VERSION` detected dynamically from host `pi --version` (verified `>= MIN_PI_VERSION`), rebuilding in ~15 seconds on `pi update`.
  - Host `pi-orchestrator-config` is bind-mounted `:ro` at `/opt/pi-config`, so daily `pi-config` updates need zero image rebuilds.
  - Built images are tagged `localhost/pi-peer:<12-char sha256>` and stale tags are pruned after each successful build.
- **Non-blocking background pre-warm & zero-wait fallback:** enabling `coms_peer_sandbox: "podman"` or starting an interactive session triggers a file-locked (`~/.pi/run/podman-peer-build.lock`) background build logging to `~/.pi/logs/coms/podman-build.log`, with a compact TUI and PiDash build status indicator (`🐳 Building peer image…`). If `coms_peer_spawn` runs while a new tag is building and an older cached `localhost/pi-peer:<hash>` exists, the peer boots immediately on the cached image; on a cold first build, `coms_peer_spawn` returns a non-blocking status message with the log path.
- **Host-agnostic isolation, resource limits, concurrency cap & teardown:** containers use deterministic identity-hashed names (`pi-peer-<project>-<cname>-<hash8>`), `--init` (zero zombie processes), and signal/process-group reaping in `scripts/podman-peer-entrypoint.sh` (spawning `pi` in its own process group with `detached: true`, trapping `SIGTERM`/`SIGINT` during both bash setup and Node supervision, signaling `-pgid` plus `/proc`-discovered detached descendants, and escalating to `SIGKILL` after `PI_PEER_REAP_GRACE_MS` — default `3000ms` — on both signal teardown and peer exit so stopped/timed-out peers leave zero orphan processes, while unconditionally enforcing `RTK_TELEMETRY_DISABLED=1`). Containers also apply configurable `--cpus` (`coms_peer_sandbox_cpus`, default `4`, `1`–`128`), `--memory` (`coms_peer_sandbox_memory`, default `"4g"`, `128m`–`512g`), and `--pids-limit` (`coms_peer_sandbox_pids_limit`, default `512`, `64`–`8192`) with fail-safe range validation and persisted `resources: { cpus, memory, pidsLimit }` in supervisor metadata, dynamic `--userns=keep-id:uid=1000,gid=1000`, SELinux `--security-opt label=disable` only when `/sys/fs/selinux/enforce` is `1` (never `:Z`/`:z` on host `~/.pi/`), per-container sandboxes under `~/.pi/sandboxes/<container>` (outside `~/.pi/coms/`) with `git clone --no-hardlinks` and credential-stripped HTTPS `origin` + `gh auth setup-git` (zero `~/.ssh`), automatic `prek install` (falling back to `pre-commit install`) for repositories containing `.pre-commit-config.yaml` when `core.hooksPath` is unset and no `pre-commit` hook exists yet (fresh sandbox clones omit gitignored workspace dependencies such as `node_modules/`, so repo hooks requiring them fail fast with their install hint until installed, matching fresh native clones), read-only `auth.json`/`models.json`, read-only host global gitignore mounted at `/opt/gitignore.global:ro` (staging a read-only sandbox copy when the host path contains `:` characters incompatible with Podman `-v` syntax) and wired into `gitconfig.seed` (`[core] excludesFile = /opt/gitignore.global`, with any missing `.pi/` or `.worktrees/` defaults added to the workspace `.git/info/exclude`, or falling back to a container-local `~/.config/git/ignore` with `.pi/` and `.worktrees/` when unset on the host), direct `pi-ws-server` connectivity over `host.containers.internal` using a per-container minted bearer token (zero COMS `projects/` or `sockets/` bind mounts; requires `pi_ws_bind` to be non-loopback such as `0.0.0.0` or a LAN IP), and per-container `0700`/`0600` host-supervisor Unix-domain-socket bridges for both **PiDash** (`/opt/pidash-bridge/bridge.sock`, `PI_PIDASH_BRIDGE_SOCK`, `PI_PIDASH_HOST=127.0.0.1`, forwarding only `GET /api/health` and `GET /ws/pi` with host-injected container/workspace identity headers while rejecting `/ws/async`, `/ws/browser`, and `/api/*` with `403`) and **PiDiff** (`/run/pi-pidiff/s`, `PI_PIDIFF_BRIDGE_SOCK`, `PI_PIDIFF_HOST=127.0.0.1`, health-probed from `.pi/run/pidiff.{port,pid}` without auto-spawning). Inside the container, `scripts/podman-peer-entrypoint.sh` runs lightweight Node loopback TCP→UDS proxies on `127.0.0.1:$PI_PIDASH_PORT` and `127.0.0.1:$PI_PIDIFF_PORT` (no `socat`), and on the host both bridges dynamically resolve `resolveLocalProbeHost(bind)` from live `pidash_bind`/`pidash_port` and `pidiff_bind`/`pidiff.port` per connection — so containerized peers work seamlessly whether host daemons bind `127.0.0.1`, `::1`, `0.0.0.0`, `::`, or any concrete LAN/Tailscale/VPN subnet IP, and survive live daemon rebinds without restarting the container. `coms_max_concurrent_peers` (global-only, default `5`, `0` = unlimited, max `32`) caps simultaneously running supervised peers across projects atomically via `pi-ws-server` (`coms.slot.reserve` / `coms.slot.release`) on both `coms_peer_spawn` and `/coms` revive without counting interactive user TUI sessions. Callers never pre-check or self-cap — when `coms_peer_spawn` hits the cap, the runtime rejects the spawn with a clear error, registers the session on `pi-ws-server`'s waitlist (`coms.waiter.register`, deduplicated per session with lease TTL and disconnect cleanup), wakes immediately on hub `coms.slot.released` / `coms.peer.left` events (on peer kill, peer exit, slot release, or raising `coms_max_concurrent_peers`), and automatically delivers a single follow-up notification once a slot opens (cleaning up all timers and cancelling the hub waiter when empty or on `session_shutdown`).
- **Read-only host config, skills, rules, agents, prompts, and package mirroring:** on every container start and respawn, `prepareSandboxAgentDir` stages dereferenced read-only snapshots (skipping `.git`, broken symlinks, symlink loops, and symlinks pointing to secret or excluded host targets) and bind-mounts them strictly `:ro` into the container:
  - **Global `~/.pi/` and `~/.pi/agent/` static mounts (`:ro`):** `~/.pi/pi-config-settings.json`, `~/.pi/pi-config-settings.jsonc`, `~/.pi/web-search.json`, `~/.pi/skills/`, `~/.pi/agent/rules/`, `~/.pi/agent/mcp.json`, `~/.pi/agent/secrets.jsonc`, static JSON/JSONC config files directly under `~/.pi/agent/extensions/` (for example `gortex.json`, mounted individually without clobbering the writable container extensions directory), plus existing `:ro` mounts for `auth.json`, `models.json`, `~/.pi/agent/{skills,agents,prompts}`, and `~/.agents/skills` (`~/.pi/agent/themes/` is intentionally omitted because headless peers have no TUI). Dynamic, runtime, log, cache, backup, and host-secret paths under `~/.pi/` are **strictly excluded** from `:ro` mirroring: directories `logs/`, `run/`, `tmp/`, `cache/`, `sessions/`, `tasks/`, `coms/`, `coms-net/`, `sandboxes/`, `statuspage/`, `pidiff-ports/`, `blobs/`, `cron/`, `data/`, `cli-model-cache/`, `cli-sessions/`, `cli-specialist-plugin/`, `web-search-cache/`, `pinfo/`, `memory/`, `lsp/`, `pi-config/` and files `.env`, `*.env` (including `discord.env`), `discord-state.json`, `*.log`, `*.lock`, `*.db`, `*.sqlite*`, `*.bak.*`, `pi-config-last-version`, and `.approval-hmac-key`.
  - **Host packages & `settings.json`:** non-bundled packages and local `extensions`/`skills`/`prompts` entries from host `settings.json` (including `git:`, `npm:`, and local paths such as `ponytail`) are mirrored `:ro` under `/opt/host-packages/<slug>` and registered in the regenerated container `settings.json` with zero network downloads.
  - **Project-local `<repo>/.pi/` static sync (`syncProjectPiResources`):** all static project `.pi/` resource directories (`skills/`, `agents/`, `prompts/`, `rules/`, and any other static config subdirectories) and static top-level config files (`pi-config-settings.json`, `pi-config-settings.jsonc`, `settings.json`, `mcp.json`, `gortex.json`, `work-status.json`, `secrets.jsonc`, and other non-excluded static files) — resolving the main repository root via `git rev-parse --git-common-dir` for linked worktrees with worktree overrides on top — are dereference-copied into `<workspaceDir>/.pi/` with `.pi/` excluded via `.git/info/exclude` (keeping `git status` clean), tracked Git paths untouched, peer edits/deletions preserved via content-hash tracking, and sandbox workspace trust seeded in `agent-dir/trust.json`. Dynamic, runtime, log, cache, backup, and integrity paths under `<repo>/.pi/` are **strictly excluded**: directories `cron/`, `data/`, `git/`, `memory/`, `npm/`, `run/`, `tasks/`, `tmp/`, `logs/`, `cache/` and files `*.bak.*`, `*.log`, `*.lock`, `*.db`, `*.sqlite*`, `.approval-hmac-key`, `.env`, and `*.env`.
  - **Direct `:rw` shared memory & SQLite data bind-mounts (`~/.pi/{memory,data}` & `<main-repo-root>/.pi/{memory,data}`):** host `~/.pi/memory` and `~/.pi/data` (SQLite WAL embeddings/scoring/provenance/session-search/review-learning store; non-symlink verified) are bind-mounted directly read-write at `/home/peer/.pi/memory:rw` and `/home/peer/.pi/data:rw`, and the main repository root's `<main-repo-root>/.pi/memory` and `<main-repo-root>/.pi/data` (resolved via `git rev-parse --git-common-dir` so peers spawned from `.worktrees/...` share the real main repository memory and SQLite store) are bind-mounted directly read-write at `<workspaceDir>/.pi/memory:rw` and `<workspaceDir>/.pi/data:rw` (skipped if tracked in Git or colliding with an existing non-directory; `memory/` and `data/` stay excluded from `syncProjectPiResources` file copying so nothing is duplicated across the bind mounts, per-peer `pi-config-review-state` stays isolated in container-local `<workspaceDir>/.pi/run/state.db` via `getWorktreeStateDbPath`, host `~/.pi/agent/.approval-hmac-key` stays strictly unmounted, and `:Z`/`:z` relabeling is never applied).
  - **Supervised-peer background/daemon guards (`isHeadlessChildSession`):** supervised COMS peers (`PI_COMS_SUPERVISED_PEER=1`) and subagent children (`PI_SUBAGENT_CHILD=1`) skip host-only background services (`statuspage` startup auto-spawn/registration while keeping read-only `status` inspection via `daemon_manage`, background memory `dreaming`, `review-learning` Part A LLM distillation while keeping read-only recall hooks active, post-merge `pr-retro`, and `cron` leader election/execution), omit `coms_peer_spawn`/`coms_peer_kill` (keeping read-only `coms_peers` and `coms_send` active), and refuse mutating `daemon_manage` actions (`start`/`stop`/`restart`, permitting read-only `status`) so mirrored global settings and shared `:rw` `memory/`/`data/` mounts never launch duplicate background workers or disturb host daemons.
  - **Provisioning extra untracked/gitignored files into a running Podman peer:** because Podman peers start from a clean Git clone (plus mirrored static `~/.pi/` and project `.pi/` files), if a running peer needs extra untracked or gitignored repo files or folders (such as local helper/test directories or fixtures) to run tests or builds, copy them from the host:
    - **Into the peer's workspace (preferred):** `cp -a <host-src> <peer-workspace>/<rel-dest>` — the workspace path reported by `coms_peers` is bind-mounted `:rw` at the identical path inside the container, preserving permissions with zero container-layer overhead.
    - **Anywhere inside the container (including outside the workspace, e.g. `/home/peer/...`):** `podman cp <host-src> <container>:<container-dest>` using the container name reported by `coms_peers`.
    - **Safety:** never copy host secrets (`~/.ssh`, `~/.aws`, `.env`, keys) unasked, and ensure any paths copied into the peer workspace remain gitignored so the peer does not commit them.
- **Read-only host Qodo CLI & auth mirroring (`~/.qodo`):** when host `~/.qodo` contains `bin/qodo.mjs` or `bin/qodo` (and resolves to a Podman-mountable path with no colons or control characters), `scripts/coms-peer-supervisor.mjs` mounts host `~/.qodo` read-only at `/opt/host-qodo:ro` and forwards the resolved container-relative launcher path so in-tree absolute host symlinks stay valid across the mount boundary (cleanly skipped when absent). On startup, `scripts/podman-peer-entrypoint.sh` creates a writable `/home/peer/.qodo` (`0700`), copies host auth and config files (`auth.key` with `0600`, `config.json`, `device.id`, `catalog.json`, `public-skills.json`, `cli-managed-skills.json`, `update-base-url` when present) so Qodo lockfiles and review checkpoints stay container-local without touching host `~/.qodo`, symlinks `bin/qodo.mjs` (and `libexec` when present), generates a container-local `/home/peer/.qodo/bin/qodo` wrapper setting `QODO_HOME="${QODO_HOME:-$HOME/.qodo}"` before `exec node "$HOME/.qodo/bin/qodo.mjs" "$@"` (falling back to symlinking `/opt/host-qodo/bin/qodo` for standalone binaries), and puts `/home/peer/.qodo/bin` on `PATH` and `QODO_HOME=/home/peer/.qodo` in the runtime environment (in both `Containerfile.peer` and `scripts/podman-peer-entrypoint.sh`).
- **Liveness, runtime icons, kill, and shell access:** containerized peers record `container` (`PI_COMS_CONTAINER_NAME`) and optional `host_pid` (`PI_COMS_HOST_PID`) in their registry entries so `isRegistryRowAlive()` stays accurate across PID namespaces. Every peer row in the TUI `coms-pool` widget (active and stale), `/coms` overlay, `coms_peers`, and PiDash (`ComsPanel` and supervised peers in `SessionSidebar`) displays **`🐳`** for rootless Podman sandboxed peers and **`💻`** for native host peers, with per-peer resource limits (`cpus`, `memory`, `pidsLimit`) and active supervised cap (`N/M`) surfaced in `/coms` detail and PiDash `ComsPanel`. `coms_peer_kill` derives the verified container target from host-owned supervision records, also scans live `coms-peer-supervisor.mjs` processes and running `pi-peer-*` Podman containers (filtered by project/name) so disconnected or orphaned peers absent from `pi-ws-server` are still stopped, signals the supervisor for graceful `podman stop` followed by cleanup (escalating to `podman rm -f -- <container>` only if needed), and revokes any matching `pi-ws-server` peer bearer tokens. Open an interactive shell with `podman exec -it <container> bash` (no `sshd`). Live peers (including `provider`, `model`, `requestedProvider`, `requestedModel`, `container`, `sandbox: "podman" | "off"`, `hostPid`, and `resources`) plus top-level `activeSupervisedPeers`, `maxConcurrentPeers`, `spawnWaiters`, and `waitingForSlot` are exposed on localhost-only PiDash `GET /api/peers` (returning `{ project, total, busy, idle, activeSupervisedPeers, maxConcurrentPeers, spawnWaiters, waitingForSlot, peers }`; pass `?format=array` for legacy array-only callers), and PiDash `ComsPanel` displays the active waiting-session count alongside the `cap N/M` badge whenever sessions are waiting for a peer slot.
- **Container-local bash-policy relaxation:** inside a verified Podman peer sandbox (`inContainer === true` from `/run/.containerenv` or `/.dockerenv` plus valid `PI_COMS_CONTAINER_NAME`), container-local destructive rules (`rm -r` incl. relative paths, `git reset --hard`, `git clean --force`, `find -delete`, `find -exec rm`, `xargs rm`, `chmod/chown 777`) pass without UI confirmation and log `dangerous_gate_podman_sandbox_exempt`. Shared `:rw` COMS mounts (`$PI_COMS_DIR` / `~/.pi/coms`), `/home/peer`, `$HOME`, `/`, ambiguous dynamic/glob targets, `sudo`, `mkfs`, `dd`, bare shells, and all remote/git/credential/settings guards stay strictly blocked ([Safety Enforcements](safety-enforcements.html#rootless-podman-peer-sandbox-relaxation)).

### Why Use Remote Peers?

Offloading supervised COMS peers to one or more remote machines (a home server, build box, or workstation) unlocks five practical advantages while keeping one unified Pi workflow on your hub host:

- **Survive hub-host sleep, suspend, or reboot:** By default (`remote_peer_hub_lease_seconds: 0`), remote Podman containers never self-terminate when your hub host goes offline. They keep executing tasks while your primary host is asleep or rebooting, persist finished replies in a container-local `0o600` outbox (`$PI_CODING_AGENT_DIR/coms-pending-replies.jsonl`), automatically reconnect with bounded backoff (`WsHubClient`), re-adopt into `pi-ws-server` (restoring live TUI peer cards, PiDash `/api/sessions`, `machines` active counts, and `coms_peer_kill` metadata), and flush buffered results idempotently as soon as the hub host returns.
- **Multiply parallel capacity (`local + remote` pool):** Scale concurrent multi-issue and multi-PR work beyond what a single machine can comfortably run by combining local slots with per-machine `maxPeers` capacity across your remote pool.
- **Keep your primary host cool and responsive:** Move CPU- and memory-heavy builds, test suites, and parallel coding agents onto dedicated remote hardware so your primary host stays quiet, cool, and snappy for interactive work.
- **Near-zero remote host setup:** Remote hosts require **only `rex server` and `podman`** — zero host Node, Pi, Git, or npm dependencies. Everything runs inside the synced, content-hashed `localhost/pi-peer:<hash>` container image.
- **100% Podman isolation & single `pi-ws-server` control plane:** Every remote peer runs in a rootless Podman container (`backend: "podman"` only; unsandboxed native remote peers are disabled fail-closed) and connects back to the single authoritative `pi-ws-server` hub on your primary host for COMS, PiDash, PiDiff, Discord, and Status Page visibility.

### Remote Machine Spawning (`/coms-machines` & `coms_peer_spawn(..., machine)`)

Configured remote machines in global `remote_machines` are **100% Rex-only and 100% Podman-only** (`backend: "podman"` only; unsandboxed native remote peers are disabled fail-closed for security). Remote hosts require **only `rex server` and `podman`** — zero host Node, Pi, Git, or npm dependencies (local `coms_peer_sandbox` is unaffected):

- **Hub-host sleep/reboot resilience (`remote_peer_hub_lease_seconds`):** Global-only `remote_peer_hub_lease_seconds` (env `PI_REMOTE_PEER_HUB_LEASE_SECONDS`, default `0`) controls how long an idle remote Podman peer tolerates an unreachable hub before self-terminating. At the default `0`, no hub-disconnect `podman rm -f` watchdog is armed, so containers finish their work through hub-host sleep, suspend, or reboot until explicitly stopped via `coms_peer_kill` (exited containers are still removed cleanly on normal exit). Set a positive integer (seconds) to opt back into automatic idle-orphan cleanup after prolonged hub loss (busy peers writing `$PI_CODING_AGENT_DIR/.coms-peer-busy` are never killed mid-task). For loopback-bound hubs (`pi_ws_bind: "127.0.0.1"`), `pi-ws-server` automatically recreates scoped `rex forward share` tunnels on startup (verified against persisted `WsHubTokenStore` SHA-256 digests) and updates `$PI_CODING_AGENT_DIR/ws-hub-endpoint.json` in each surviving remote peer's bind-mounted agent directory so `WsHubClient` picks up the fresh tunnel URL on its next reconnect tick without needing a non-loopback bind. While offline, `WsHubClient` retries indefinitely with bounded backoff (up to 20s), completed replies buffer atomically in `$PI_CODING_AGENT_DIR/coms-pending-replies.jsonl` (`0o600`, max 50 entries, lock-coordinated and scoped per session), and reconnecting peers automatically re-register (`coms`, `runtime` for PiDash `/api/sessions`, live `busy`/`idle` heartbeat), re-adopt active supervision records (bound strictly to hub-minted `remote-rex:` peer token metadata so `coms_peer_kill` works post-reboot), and flush buffered replies idempotently (delivering to an active local project orchestrator after the post-restart reconnect grace window if the original sender session rebooted).

- **Pool management & automatic Rex setup (`/coms-machines`):** Run `/coms-machines` in an interactive TUI to list machines, add a Podman machine (`a` — prompts for SSH port with default `22`, auto-provisions remote `~/.pi/pi-config-settings.json` with `0o600` via Rex), re-sync remote config (`s`), sync remote Rex version to match the local hub (`u`), sync/build the resolved content-hashed `localhost/pi-peer:<hash>` Podman image (`i` — via Rex), view the reusable `pi_ws_hub_token` anytime (`t`), run a Rex both-ends + Podman + hub connectivity probe (`p`), enable/disable (`e`), rotate token (`r` — re-syncs remote config), or remove (`x` — revokes tokens and disconnects active peers).
- **Rex version mismatch detection & automatic Rex sync (`machines.sync_rex`):** `probeRexBothEnds()` compares normalized local (`rex version`) and remote (`rex -S ssh://<target> whoami --json`) Rex versions and infers the release channel (`stable`, `preview`, `snapshot`). When versions diverge, the probe flags `versionMismatch: true` with structured `userAction` guidance. Running Sync Rex (`machines.sync_rex` RPC, PiDash **Sync Rex**, or `/coms-machines` `u`) upgrades user-local (`~/.local/bin/rex` via downloaded temp installer, never `curl | bash`) or passwordless-sudo RPM/DEB installs strictly over Rex, verifies the on-disk `rex version` matches, automatically triggers a cgroup-safe non-blocking systemd restart (`systemctl --user restart --no-block rex.service` when `rex.service` is active, else `systemd-run --user --no-block sh -c 'rex server stop && rex server start'` — Rex runs with `--restore` by default, so ordinary Rex sessions do not block restart), and polls `whoami --json` until versions match. When unattended completion is unsafe or impossible, it stops with structured `userAction` steps and copyable commands: active supervised COMS peers (`restart_required` / `active_peers`, requiring peers to stop or explicit `forceRestart: true` confirmation), interactive sudo password required (`user_action_required` / `sudo_password_required`), or unsupported platform / non-systemd host (`unsupported_platform` / `manual_restart_required`).
- **Rex server transport, detached blocks, & native host registry (required on both ends):** Requires `rex server` installed on **both ends** (`rex server` brings the `rex` CLI itself) plus rootless `podman` on each remote host — install `rex server` on the local hub (`https://www.superlogical.com/rex/docs/installation` or Step 6 of `scripts/install.py`) and on each remote machine (`rex server install ssh://<target>`). Verifies both ends via `rex version` and `rex -S <target> whoami --json`, syncs configured remote machines into the local Rex server's native host registry (`hosts.list` / `hosts.put` / `hosts.remove`) on `machines.add`, `machines.probe`, `machines.sync`, and `machines.remove` (fail-soft when the local Rex server lacks a state directory) so `-S <alias>` routes natively by host label (falling back to `ssh://<user>@<host>[:<port>]` when unregistered or when a per-machine `identityFile` override is configured), lazily creates/reuses ONE 0-window `pi-peers` session per remote Rex server (`session.list` / `session.create` omitting `initial_windows` — multi-Pi safe with zero session sprawl), launches isolated Podman peer containers and one-shot helper scripts as **detached blocks** via `session.new_block` (`flavor: "com.superlogical.terminal.shell"`, `idempotency_key`, `exit.on_completion` — zero tabs and zero windows ever opened in `General` or any active user Rex session), waits for completion via native `rex wait` + `block.method` (`process`), captures 64 MiB unwrapped scrollback via `block.method` (`format`, with `rex capture` fallback), tears down via `rex send-key ctrl+c` + `block.close`, copies bundles/extras via `rex cp` (NEVER passing secrets via `rex --env` or terminal `options.env` — secrets remain in `0o600` temp files deleted on launch), resolves content-hashed `localhost/pi-peer:<hash>` for Podman via `extensions/shared/podman-image-target.ts` (never `:latest`), automatically builds missing images natively on remote Podman hosts via `syncRemotePodmanImageViaRex`, handles unpushed local branches cleanly, and automatically tunnels loopback `pi-ws-server` hubs via `rex forward share` fronted by `createScopedRexHubProxy` (constant-time per-peer bearer auth). Missing or failing `rex server` fails loud with the exact Rex command, exit code, stderr, and both-ends install steps — raw `ssh` binary calls are mechanically forbidden by `npm run check:arch`, and any `backend !== "podman"` entry is rejected fail-closed.
- **Full local-to-remote Podman peer runtime parity:** Remote Podman peers share the exact same container runtime contract as local Podman peers instead of a stripped-down shell wrapper:
  - **Entrypoint (`/opt/entrypoint.sh:ro`):** Runs `scripts/podman-peer-entrypoint.sh` directly inside `podman run -d`, applying `RTK_TELEMETRY_DISABLED=1`, `TMPDIR` normalization, git identity/global gitignore setup, `gh auth setup-git`, Qodo auth seeding, and Node-managed `pi --mode rpc --coms` stdin keepalive (zero premature EOF exit on detached containers and clean descendant reaping on shutdown).
  - **Cached `/opt/pi-config:ro` + `settings.json` rewrite:** Syncs the host's deployed `pi-orchestrator-config` runtime files once per deterministic SHA-256 content hash via `rex cp` + atomic remote extraction into `~/.pi/remote-runtime/pi-orchestrator-config-<hash>` (0s transfer on cache hit), mounts it read-only at `/opt/pi-config:ro`, rewrites the remote peer's `settings.json` so `"npm:pi-orchestrator-config"` points to `"/opt/pi-config"` (alongside `/opt/node_modules/@myk-org/pi-vertex-claude` and `/opt/node_modules/pi-web-access`), and seeds `/workspace` trust.
  - **Env passthrough (`0o600` `peer.env`):** Forwards `DEFAULT_PASSTHROUGH_ENV_KEYS` (`GEMINI_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, `GOOGLE_CLOUD_PROJECT`, `GOOGLE_CLOUD_LOCATION`, `ANTHROPIC_VERTEX_PROJECT_ID`, `CLOUD_ML_REGION`, `PI_LOG_LEVEL`, etc.), provider-scoped keys (`resolveProviderPassthroughEnvKeys`), `RTK_TELEMETRY_DISABLED=1`, `PI_PEER_PROVIDER`/`PI_PEER_MODEL`, and GitHub-origin-scoped `GITHUB_TOKEN`/`GH_TOKEN` strictly via a `0o600` `peer.env` file passed to `--env-file` and unlinked immediately after `podman run -d` (zero secrets in argv or `rex --env`).
  - **Git & Qodo parity mounts:** Stages and copies `gitconfig.seed` (`0o600`, mounted at `/opt/gitconfig.seed:ro`), optional host global gitignore (`0o600`, mounted at `/opt/gitignore.global:ro`), and strictly allowlisted host `~/.qodo` auth/config files (`0o700` dir, `auth.key` `0o600`, mounted at `/opt/host-qodo:ro`) via `rex cp` so `git commit --signoff`, `git push`, `gh`, and `qodo` work out of the box.
- **Zero-registration remote `pi` connections (`pi_ws_hub_token`):** Any remote host configured with `pi_ws_remote_url` and the hub's reusable `pi_ws_hub_token` connects directly to `/ws/peer` with zero pre-registration in `remote_machines` (stamping `remote: true` and the configured `alias` if its IP/hostname matches an entry, or a strictly sanitized `hostname` slug otherwise). `pi_ws_hub_token` is accepted only on `/ws/peer` and is never exposed to non-loopback HTTP callers.
- **Combined local + remote pool capacity & mechanical placement (`coms_peer_placement_preference`):** Local peers count solely against `coms_max_concurrent_peers` (`0` = unlimited local), and remote peers on machine `m` count solely against `m.maxPeers` — total effective concurrent peer capacity is `localMax + sum(enabledRemoteMachines.maxPeers)` (for example, `20` local + `20` remote = `40`), enforced atomically per target machine by `pi-ws-server` (`coms.slot.reserve` / `coms.slot.release`). When `coms_peer_spawn` is called without an explicit `machine` parameter, TypeScript runtime code mechanically picks the target according to global-only `coms_peer_placement_preference` (`"local"` default | `"remote"`, env `PI_COMS_PEER_PLACEMENT_PREFERENCE`): `"local"` fills local first and automatically spills over to the enabled remote machine with the most free slots (tie-broken deterministically by alias); `"remote"` fills enabled remote machines first (most free slots) and automatically spills over to local once all enabled remotes are full (falling back transparently to local when `remote_machines_enabled` is `false` or no remotes are enabled). Passing explicit `machine: "local"` or `machine: "<alias>"` pins placement to that target without spillover. When all eligible targets are full, `coms_peer_spawn` rejects with a combined breakdown (e.g. `40/40 peers active: local 20/20, mediaserver 20/20`) and registers on the waitlist, waking as soon as any eligible pool slot opens. Combined pool capacity (`local`, `remote`, `total`, `placementPreference`) is exposed on `GET /api/machines`, displayed in PiDash **Remote Machines** (`MachinesPanel`), and summarized in `/coms-machines`.
- **Visibility & attach:** Remote peers display `[remote · <machine>]` badges and pure Rex attach actions — opening a live Rex split/tab (`rex split -b "$REX_BLOCK"` / `rex window new`) when the active interactive session runs inside Rex, or providing a copyable `rex -S ssh://<target> run --focus=true -- ...` command otherwise — in `/coms`, `coms_peers`, and PiDash (`ComsPanel` + collapsible **Remote Machines** panel with combined local + remote pool capacity summary, placement preference badge, live Rex logs/exit status, version-mismatch badge, collapsible User Action instructions with Copy buttons, `Sync Rex` button with explicit Force Restart confirmation for active supervised peers, resolved `localhost/pi-peer:<hash>` target image + per-machine sync state & `Sync image` button, and copyable `pi_ws_hub_token` for loopback viewers, backed by `GET /api/machines`, `POST /api/machines/sync-image`, and `pi-ws-server` `machines.*` RPCs including `machines.sync_rex`), plus remote indicators in PiDiff, Discord (`/coms`, `/sessions`), and Status Page. When peers are connected, the TUI `coms-pool` widget header also displays `[N local, M remote]` alongside the peer count (both expanded and collapsed, dropping the breakdown before `[N peers]` on narrow terminals) and PiDash `ComsPanel` displays the matching `N local · M remote` header summary.

## Commands

| Command | What it does |
| :--- | :--- |
| `/coms-machines` | Fullscreen overlay to manage the global `remote_machines` pool strictly via Rex (`a` add & auto-configure, `s` sync hub config, `u` sync remote Rex version, `i` sync/build content-hashed Podman peer image, `t` view reusable `pi_ws_hub_token`, `p` Rex both-ends/hub probe, `e` enable/disable, `r` rotate & sync, `x` remove, `Enter` details & live Rex peer logs). Plain text when headless. |
| `/coms` | Zero-arg fullscreen P2P peers overlay: `[1] Roster` / `[2] Activity` (`f` filter, `/` search, `Space` follow, `Enter` jump-to-peer), `r` revives stopped supervised peers (resuming saved session), `f` toggles scope (`this project` / `all projects`), `q` opens the local inbound queue (`Space` multi-select `x` kill), `Space` multi-selects for `m` message / `r` revive / `x` kill, `X` kills all supervised peers in scope, `Enter` drills into peer workload. Plain text when headless. |

## Related Pages

- See [Managing Custom Agents](managing-custom-agents.html) for details.
- See [Running Background Agents and Scheduled Tasks](async-agents-and-cron.html) for details.
- See [Daemon & Websocket Networking](daemon-and-websockets.html) for details.
- See [Creating Slash Commands](custom-slash-commands.html) for details.
- See [Using the Web Dashboard](using-the-web-dashboard.html) for details.
