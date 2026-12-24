# Claude Agent SDK Provider

Use the models of your Claude plan (Pro, Max, Team) in Pi. The provider starts the `claude` you installed and signed in to, through Anthropic's official [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview).

## Prerequisites

- `pi` installed and working
- `claude` ([Claude Code](https://code.claude.com/docs/en/setup)) on `PATH`, signed in with a Claude plan

Without both, the provider stays off and nothing else changes.

## Quick Example

```bash
claude auth login
pi install npm:@myk-org/pi-claude-sdk
pi --model claude-sdk/claude-sonnet-5-6
```

The interactive installer (`uv run scripts/install.py`) also offers **pi-claude-sdk** when it finds `claude`.

> **Note:** The Agent SDK package brings its own copy of `claude` (about 330 MB). npm downloads it, but this provider always starts yours.

## Models

The list comes from your `claude`, so it shows what your plan offers and changes with it:

```bash
pi --list-models claude-sdk
```

Use `claude-sdk` with one of these ids wherever a setting takes a provider/model pair, such as [agent overrides](configuration.html). Pi's thinking levels map to Claude's effort levels. Current Claude models always think, so `off` is not offered.

## How it works

1. When Pi starts, the provider finds `claude`, asks `claude auth status` whether it is signed in with a plan, and reads the model list. No prompt is sent.
2. The first message of a session starts one `claude` process, which stays for the session. Later requests send only what is new, so Claude's prompt cache keeps working.
3. Claude gets Pi's system prompt and Pi's tools. Claude Code's own tools, settings, hooks, MCP servers, memory, and compaction are off. Every tool call runs in Pi, with Pi's checks and display.
4. A new process gets the earlier conversation as text. This happens after a compaction, a branch or a resumed session.

## Your account and Anthropic's terms

- You sign in with `claude` itself. The provider never reads, stores, or sends your credentials.
- Usage counts against your plan's limits. The prices Pi shows are what the same tokens would cost on the API, not a bill.
- `ANTHROPIC_*` variables (API keys, gateways) and the Vertex and Bedrock switches are not passed on, so requests cannot end up on another account by accident.

Anthropic's rules for plans in other tools can change. Read [Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance) and [Using the Agent SDK with your Claude plan](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan) before you rely on this. For shared or commercial use, use an API key or the [Vertex provider](vertex-claude-provider.html).

## Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `PI_CLAUDE_SDK_BINARY` | `claude` on `PATH` | Full path of another `claude` |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | Passed on, for a login kept in another folder |
| `PI_LOG_PI_CLAUDE_SDK` | `info` | Level of `~/.pi/logs/pi-claude-sdk/` (`debug`, `info`, `warn`, `error`, `off`) |

## Limits

- Pi's temperature and maximum output length settings have no effect here.
- [Podman peers](inter-agent-communication.html) cannot use it, because your Claude login is not copied into containers.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| No `claude-sdk` models | Run `claude auth status`. It must show a `claude.ai` login. Then `/reload` in Pi |
| Still none | Read the newest file in `~/.pi/logs/pi-claude-sdk/`; it says why the provider stayed off |
| "Run claude auth login" | The login expired. Sign in again, then `/reload` |
| Usage limit message | Your plan's limit is reached. Wait for the reset or choose another provider |
