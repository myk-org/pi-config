---
requires: coms_active
---
# Coms Protocol — Inter-Agent Communication

## Overview

P2P communication system for talking to other pi sessions on the same machine.

| System | Activation | Tool prefix | Transport |
| --- | --- | --- | --- |
| **P2P** (coms) | Auto-registered on interactive TUI startup (`coms_auto_start: true`, `PI_COMS_AUTO_START=0` to opt out); on demand via `coms_start` or `pi --coms` | `coms_` | Direct peer-to-peer |

## Activation

Interactive TUI sessions auto-register on COMS at startup (and across `/new`, `/resume`, `/fork`)
when `coms_auto_start` is `true` (default; set `false` or `PI_COMS_AUTO_START=0` to disable). Call
`coms_start` yourself when auto-start is disabled or skipped (for example in non-TUI sessions) — an
already-open session enables coms with no slash command and no new process. `coms_stop` ends it and
keeps it stopped across `/reload`, `/resume`, and `/fork`. `pi --coms --cname <name> --project <p>`
starts spawned sessions automatically. Humans inspect peers and the local inbound queue via the
zero-arg `/coms` TUI (`f` scope, `q` queue, `m` message, `x` kill, `X` kill all).

## Two different things — do not confuse them

| You want | Call | What happens |
| --- | --- | --- |
| **This** chat to become a peer | `coms_start` | The session you are already in registers an identity and gains `coms_send`/`coms_list`. No new process, no new model. |
| **Another** pi to work for you | supervisor + `scripts/coms-peer-supervisor.mjs` | A NEW pi process with its own session, model and context. It is a peer, not this session. |

Starting coms costs nothing and is reversible with `coms_stop`. Spawning a peer costs a process and
a model context that stays warm until it is killed.

**Never spawn a peer without work to give it.** A peer that is not told what to do is not dead — it
is idle: it holds a process and a model session, answers nothing, and quietly disappears from
anyone's attention. Spawn with a `--purpose` AND assign tasks (`coms_tasks_create`) or send the first
prompt in the same breath; otherwise do not spawn.

## Spawning more agents

You can grow the pool instead of doing everything yourself:

| Action | How |
| --- | --- |
| Start a peer as its own real pi, with its own session | `pi --mode rpc --coms --cname <name> --project <p>` under `scripts/coms-peer-supervisor.mjs` (`~/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/`, falling back to this checkout): it holds the peer's stdin, records pids in `~/.pi/coms/peers/<name>.json`, and has no lifetime of its own |
| Spawn a peer | `coms_peer_spawn` with `cname` (+ optional `purpose`, `project`, `cwd`) — starts a supervised `pi --coms` process with its own session. Runtime isolation is controlled exclusively by the global `coms_peer_sandbox` setting (`"off"` default = native host process, `"podman"` = isolated rootless Podman container; cannot be overridden by the LLM — only the user can change it via `/pi-config-settings`; Podman unavailability fails closed with no native fallback). Enforces `coms_max_concurrent_peers` (global-only, default `5`, `0` = unlimited; counts live supervised peers only, never interactive TUI sessions). Podman containers apply `coms_peer_sandbox_cpus`, `coms_peer_sandbox_memory`, and `coms_peer_sandbox_pids_limit`. Registers in ~20-30s; `coms_peers` then lists it. Open an interactive shell inside a containerized peer with `podman exec -it <container> bash`. |
| Provision extra untracked/gitignored files into a running Podman peer | Podman peers start from a clean Git clone (plus mirrored static `~/.pi/` and project `.pi/` files). If a peer needs extra untracked or gitignored files or folders (such as local helper/test directories or fixtures) to run tests or builds, copy them from the host: prefer `cp -a <host-src> <peer-workspace>/<rel-dest>` for workspace files (the workspace path reported by `coms_peers` is bind-mounted `:rw` at the identical path inside the container, preserving permissions without container-layer overhead), or use `podman cp <host-src> <container>:<container-dest>` (using the container name from `coms_peers`) to copy anywhere inside the container including outside the workspace (e.g. `/home/peer/...`). Never copy host secrets (`~/.ssh`, `~/.aws`, `.env`, keys) unasked, and ensure copied workspace paths stay gitignored so peers do not commit them. |
| See spawned peers | `coms_peers` (human: `/coms`) scoped to THIS project by default; pass `project: "*"` (tool) or press `f` in `/coms` for every project. Containerized peers show their deterministic `pi-peer-<project>-<cname>` name. `/coms` overlays like `/async`: ↑↓ navigate, Space multi-select, `m` message, `x` kill, `X` kill all, `q` inbound queue, plain text when there is no UI |
| Stop one peer / all peers | `coms_peer_kill` with `name` (add `project` when the name exists in several) or `all:true` (human: `/coms` → `x` / `X`). Stops native supervisors with `SIGTERM` and containerized peers with `podman rm -f <container>`. Only peers a supervisor started are killable — never your own session. |

Rules for spawning: a peer is an independent process that outlives this session, so **always**
report what you spawned (`coms_peers` output) and stop peers you no longer need. Never spawn more
than the task justifies — each peer is a real model burning real tokens. Scrub
`__PI_CONFIG_SESSION_ID` from the peer's env or coms adopts your session id and its socket bind
fails. Use `coms_list` for connected peers.

## Headless Peers and `ask_user`

Supervised COMS peers run headlessly (`pi --mode rpc`, `PI_COMS_SUPERVISED_PEER=1`) with no TUI attached.
The runtime skips registering `ask_user` on supervised peers and blocks non-TUI `ask_user` calls.

- **Headless / supervised peers:** never call `ask_user`. Route all user questions, decisions,
  clarifications, or approvals to the main LLM / requesting peer via `coms_send` (or in your reply to an inbound message).
- **Interactive TUI sessions** (including the main LLM session that spawns COMS peers): retain `ask_user` unchanged.

## Tool Reference

All `coms_*` tools live in the `coms` `codemode` namespace — call them via `codemode` (`await tools.coms_peers({})`, `await tools.coms_send({ ... })`, batchable with `Promise.allSettled`).

| Action | Tool |
| --- | --- |
| List connected peers | `coms_list` |
| Send message / structured tasks | `coms_send` |
| Poll for response | `coms_get` |
| Clear / delete / edit / prioritize your queued msgs | `coms_queue_clear` / `coms_queue_delete` / `coms_queue_edit` / `coms_queue_prioritize` |
| View / kill local inbound queue | `coms_local_queue` (human: `/coms` → `q`) |
| Create / update / delete / list / get peer tasks | `coms_tasks_create` / `coms_task_update` / `coms_task_delete` / `coms_task_list` / `coms_task_get` |

## Inbound Messages — How to Reply

Inbound messages appear as `[from <peer> @ <cwd>] <message>`. Your assistant text IS the reply — the `agent_end` hook captures it and sends it back automatically.

❌ **Never call `coms_send` to reply** — that starts a new outbound conversation instead of replying.

## Outbound Messages — How to Initiate

To start a conversation: call the send tool, then **end your turn**.
The peer's response auto-delivers as a followUp message — no polling needed.
Use `coms_get` only for non-blocking status checks.

## Message Queue

Inbound messages process in FIFO order. If multiple arrive while the peer is busy, they queue — each gets its own turn and response, nothing is dropped.

## Queue Management

When sending corrected or updated instructions that supersede previous messages, use queue management to prevent peers from processing stale messages:

### Clear previous messages before sending

```text
coms_send(target="peer", prompt="Updated instructions", clearPrevious=true)
```

This clears all YOUR pending (unprocessed) messages from the peer's queue before delivering the new one. Use when previous messages are outdated.

**Queue Rules:**

- You can only manage YOUR OWN pending messages (never other senders' or the currently processing message)
- `msg_id` is returned by `coms_send` — track it to manage later
- Use `clearPrevious` when sending corrections — it's the most common pattern
- `coms_queue_edit`, `coms_queue_delete`, and `coms_queue_prioritize` are fire-and-forget (transport ack only;
  dequeue races, missing `msg_id`, or ownership mismatches can silently no-op — verify via subsequent responses)

## Structured Task Delegation

Use the `tasks` parameter to delegate structured work items alongside messages. Tasks appear in the peer's task widget:

```text
coms_send(target="coder", prompt="Implement these features", tasks=[
  {"subject": "Add auth middleware", "description": "JWT validation for all /api routes"},
  {"subject": "Write tests", "description": "Unit tests for auth middleware"}
])
```

### Recommended Pattern

1. Create tasks on the peer via `coms_tasks_create`
   - Automatically adds a "Report completion to sender" task, blocked by all other tasks
   - Automatically sends a message to the peer to start working
2. Monitor progress via `coms_task_list` / `coms_task_get` (no message sent)
3. The peer works through tasks, updates status, reports when done via the final report task

## Remote Task Management

`coms_task_update` and `coms_task_delete` only work on tasks with matching `coms_origin` — you can only modify tasks you created.
Tasks write directly to the peer's task store file, and the peer's `fs.watch` updates their task widget instantly (no message sent, no notification).
