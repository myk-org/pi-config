---
requires: coms_active
alwaysApply: false
tools: ["coms_*"]
keywords: ["coms", "peer*", "spawn*"]
---
# Coms Protocol — Detailed Reference

## Spawning & Managing Peers

| Action | How |
| --- | --- |
| Spawn a peer | Call `coms_peer_spawn` (`cname`, `purpose`, optional `project`, `cwd`, `model`). Call `list_models` first for `provider/model-id` (bare `model-id` inherits caller's provider). Never pre-check or self-cap — when you need a peer, call `coms_peer_spawn` directly; the runtime enforces `coms_max_concurrent_peers` in code, tags this session as waiting when full, and automatically notifies this session when a slot frees up. Registers in ~20–30s (`podman exec -it <container> bash` opens a shell inside containerized peers). |
| Provision extra files into a Podman peer | Podman peers clone git cleanly. For extra untracked/gitignored workspace files, use `cp -a <host-src> <peer-workspace>/<rel-dest>` (bind-mounted `:rw`, keep gitignored); outside the workspace use `podman cp <host-src> <container>:<dest>`. Never copy host secrets (`~/.ssh`, `~/.aws`, `.env`, keys) unasked. |
| List / stop peers | `coms_peers` (pass `project: "*"` for all projects); `coms_peer_kill` with `name` (or `all: true`). Scrub `__PI_CONFIG_SESSION_ID` if launching a manual peer. |

## Queue Management

- To clear or delete pending outbound messages, call `coms_queue_inspect(target)` first to obtain a `preview_id`, then pass it to
  `coms_queue_clear(target, preview_id)` or `coms_queue_delete(target, msg_id, preview_id)` (`coms_send` has no `clearPrevious` parameter).
- You can only manage your own pending messages; `coms_queue_edit` and `coms_queue_prioritize` return a definitive ack (errors like `not_found`/`not_owned` surface
  in the tool result) and affect only queued messages, never the currently processing one.

## Structured & Remote Tasks

- Prefer `coms_tasks_create` to delegate structured work (auto-adds a blocked "Report completion to sender" task and notifies the peer); monitor non-blockingly
  via `coms_task_list` / `coms_task_get`.
- `coms_task_update` / `coms_task_delete` apply only to non-`in_progress` tasks created by your current session.
