# MCP Servers

pi-config does not ship an MCP client — MCP is built into Pi (`builtin:mcp`). Refer to
Pi's own `docs/mcp.md` for `mcp.json` configuration, `/mcp`, `pi mcp`, OAuth, protocol
versions, and tool exposure.

This page documents only the `pi-config`-specific integrations around Pi's built-in MCP
client.

## One-Time Legacy `mcpc` Config Migration

Before Pi's built-in MCP client, `pi-config` used the external `mcpc` binary, which read
`~/.pi/pi-config/mcp.json`. Because `builtin:mcp` reads `~/.pi/agent/mcp.json`,
`extensions/shared/mcp-config-migration.ts` copies the legacy file on startup when:

- `~/.pi/pi-config/mcp.json` exists, and
- `~/.pi/agent/mcp.json` does **not** already exist.

An existing `~/.pi/agent/mcp.json` is never overwritten, and the legacy file is left in
place for you to delete when ready. Migration results and failures are logged under
`~/.pi/logs/mcp-config-migration/`.

## PiDash & Podman Peer Integration

- **PiDash (`McpPanel`) & Discord (`/mcp`)** invoke `pi mcp list --json`, `pi mcp login`, and `pi mcp logout` for discovery and OAuth, and forward `Reconnect` / `Reconnect All` (`mcp-reconnect`) directly to the watched Pi session's live `/mcp reconnect` runtime.
- **Podman COMS peers** bind-mount `~/.pi/agent/mcp.json` read-only into
  `/home/peer/.pi/agent/mcp.json` so containerized peers see the host's configured MCP
  servers without mutating host config.
