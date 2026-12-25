---
requires: coms_active
---
# Coms Protocol — Core

P2P messaging between local pi sessions (`coms_*` tools in `coms` `codemode` namespace; detailed spawning, Podman provisioning, queue management, and remote
task docs auto-load on COMS/peer/spawn mention or any `coms_*` call).

- **Activation:** interactive TUIs auto-register (`coms_start` registers **this** session; `coms_stop` stops it).
- **Inbound (`[from <peer> @ <cwd>] <message>`):** your final assistant text IS the reply — ❌ **never call `coms_send` to reply** (that starts a new outbound
  conversation).
- **Outbound:** call `coms_send`, then **end your turn** (text, no tool call) — reply auto-delivers as a followUp (no polling; `coms_get` is non-blocking status only). Inbound
  messages arriving while busy queue FIFO.
- **Spawning (`coms_peer_spawn`):** launches a **new** pi process. Never spawn without work — pass `purpose` AND assign tasks (`coms_tasks_create`) or send the
  first prompt immediately, report spawned peers (`coms_peers`), and stop unused peers (`coms_peer_kill`).
