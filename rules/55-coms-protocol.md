---
requires: coms_active
---
# Coms Protocol — Core

P2P messaging between local pi sessions (`coms_*` tools live in the `coms` `codemode` namespace:
`await tools.coms_list({})`, `await tools.coms_send({ ... })`, batchable via `Promise.allSettled`;
use `describeNamespace("coms")` / `searchTools` for full schemas). Detailed spawning, Podman
provisioning, queue management, and remote task docs load automatically on COMS/peer/spawn mention
or any `coms_*` call.

## Activation

Interactive TUIs auto-register (`coms_auto_start: true`; `PI_COMS_AUTO_START=0` opts out). Call
`coms_start` to register this session (no new process/model) and `coms_stop` to stop it (persists
across `/reload`, `/resume`, `/fork`). Humans inspect peers and queues with `/coms`.

## Inbound & Outbound Messaging

- **Inbound (`[from <peer> @ <cwd>] <message>`):** your final assistant text IS the reply
  (`agent_end` returns it automatically). ❌ **Never call `coms_send` to reply** — that starts a
  new outbound conversation.
- **Outbound:** call `coms_send`, then **end your turn** — the reply auto-delivers as a followUp
  (no polling; `coms_get` is only for non-blocking status). Inbound messages arriving while busy
  queue FIFO; none are dropped.

## Peer Spawning Discipline

`coms_start` registers **this** session; `coms_peer_spawn` launches a **new** pi process.
**Never spawn a peer without work** — pass `purpose` AND assign tasks (`coms_tasks_create`) or
send the first prompt immediately, report spawned peers (`coms_peers`), and stop unused peers
(`coms_peer_kill`).

## Headless Peers and `ask_user`

Supervised COMS peers run headlessly (`pi --mode rpc`, `PI_COMS_SUPERVISED_PEER=1`); `ask_user` is
not registered and is blocked.

- **Headless / supervised peers:** never call `ask_user`; route questions, decisions,
  clarifications, or approvals to the main LLM / requesting peer via `coms_send` (or your reply
  text).
- **Interactive TUI sessions:** keep `ask_user` unchanged.
