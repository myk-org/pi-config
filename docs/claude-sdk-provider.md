# Claude Agent SDK Provider

Use the models of your Claude plan (Pro, Max, Team) in Pi. The provider starts the `claude` you installed and signed in to, through Anthropic's official [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview).

## Prerequisites

- `pi` installed and working
- `claude` ([Claude Code](https://code.claude.com/docs/en/setup)) on `PATH`
- A Claude plan, signed in one of these ways:

| | On your machine | In [Podman peers](inter-agent-communication.html) |
| --- | --- | --- |
| `claude auth login` | Works | Does not work: the login is not copied into containers |
| [`CLAUDE_CODE_OAUTH_TOKEN`](#sign-in-with-a-token) | Works, and is used instead of the login when both exist | Required |

The provider is part of pi-config, so there is nothing to install. Without `claude`, it stays off and downloads nothing.

## Quick Example

```bash
claude auth login
pi --model claude-sdk/claude-sonnet-5-6
```

Or start `pi` as usual and pick a model under `claude-sdk`.

- **First start:** Pi downloads the Claude Agent SDK with npm (about 70 MB on disk) into `~/.pi/agent/claude-agent-sdk/`. This runs in the background, and a message tells you when the models are ready. Without internet, Pi works as usual and tries again at the next start.
- **Later starts:** The models are there at once. Pi updates the list in the background.
- **Signing in while Pi is open:** After `claude auth login`, the models appear in the open session within about a minute.
- **Signing out:** After `claude auth logout`, the next new or resumed session removes the models and tells you so. They come back when you sign in again.

To turn the provider off, set [`claude_sdk_enabled`](configuration.html) to `false`.

## Models

The list comes from your `claude`, so it shows what your plan offers and changes with it:

```bash
pi --list-models claude-sdk
```

Use `claude-sdk` with one of these ids wherever a setting takes a provider/model pair, such as [agent overrides](configuration.html). Pi's thinking levels map to Claude's effort levels. Current Claude models always think, so `off` is not offered.

## How it works

1. When Pi starts, the provider offers the models it knows from the last start. In the background it asks `claude auth status` whether you are signed in with a plan, and reads the current model list. No prompt is sent.
2. The first message of a session starts one `claude` process, which stays for the session. Later requests send only what is new, so Claude's prompt cache keeps working.
3. Claude gets Pi's system prompt and Pi's tools. Your global and project skills are part of that prompt, and agents run through Pi's `subagent` tool, as with any other provider. Claude Code's own tools, skills, agents, settings, hooks, MCP servers, memory, and compaction are off. Every tool call runs in Pi, with Pi's checks and display.
4. A new process gets the earlier conversation as text. This happens after a compaction, a branch or a resumed session.

## Plan limits

While a session uses a `claude-sdk` model, the TUI status line and the PiDash InfoBar show how much of your plan is used, for example `Claude 5h 4% · week 0%`. Hover over it (TUI) or click it (PiDash) to see when each limit resets. The colour changes from 80%. [`codex-acp`](codex-acp-provider.html#plan-limits) shows the limits of a ChatGPT plan in the same place. A value disappears when its limit resets.

To go on by itself when the plan is used up, turn on [`auto_resume_after_limit`](configuration.html#auto_resume_after_limit).

`pi-ws-server` keeps the newest value from two sources:

- **`claude` itself** reports the limits with the first answer of a session, and may report them again later. This works with the login and with a token.
- **Every 5 minutes**, while a `claude-sdk` session is connected, `pi-ws-server` asks the `claude` on its machine for the data behind `/usage`. This sends no prompt and uses no tokens. It needs `claude auth login`.

Values of different plans and accounts are never mixed. Sessions of the same account share the newest value. With `CLAUDE_CODE_OAUTH_TOKEN`, `claude` does not name the account, so sessions with the same token share it, and there is nothing before the first answer of one of them. The values stay when you `/reload`. Two tokens of one account count as two accounts. A limit that has not started yet, because nothing was used, is not shown.

External tools find the same value, with its `plan` (`claude` or `codex`), as `planLimits` of a session in `GET /api/status` ([Daemon and WebSockets](daemon-and-websockets.html)). The account is never part of it.

## Your account and Anthropic's terms

- You sign in with `claude` itself. The provider never stores or sends your credentials. If you use a token, it computes a hash of it, so that `pi-ws-server` can tell which sessions share [plan limits](#plan-limits). pi-config does not copy your login into [Podman peers](#sign-in-with-a-token) either.
- Usage counts against your plan's limits. The prices Pi shows are what the same tokens would cost on the API, not a bill.
- `ANTHROPIC_*` variables (API keys, gateways) and the Vertex and Bedrock switches are not passed on, so requests cannot end up on another account by accident.

What Anthropic's terms say about this, as of December 2026:

- You may sign in to the unmodified Claude Code binary with your own Claude subscription ([Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)). This provider runs exactly that binary.
- Third-party developers may not offer claude.ai login or its rate limits in their products without Anthropic's prior approval ([Agent SDK overview](https://code.claude.com/docs/en/agent-sdk/overview)), and may not collect, store, or pass on your Claude credentials. This provider has no such approval. That is why you sign in and create tokens yourself.

Anthropic's rules for plans in other tools can change. Read [Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance) and [Using the Agent SDK with your Claude plan](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan) before you rely on this. For shared or commercial use, use an API key or the [Vertex provider](vertex-claude-provider.html).

## Sign in with a token

You can give `claude` a token of your own in `CLAUDE_CODE_OAUTH_TOKEN`. When it is set, it is used everywhere: by Pi on your machine, its agents, and all peers. No `claude auth login` is needed then.

For Podman peers that use `claude-sdk`, local or remote, the token is the only way. They cannot see the login on your machine, and pi-config does not copy it.

1. In your own terminal, create a token and approve it in the browser. It uses your Claude plan and is valid for one year:

   ```bash
   claude setup-token
   ```

2. `claude` prints the token once and does not save it. Set it in the shell that starts Pi:

   ```bash
   export CLAUDE_CODE_OAUTH_TOKEN="<your token>"
   ```

   To keep it, put this line in your shell profile or load it from your password manager.

3. Start Pi from that shell. A Pi that was already running does not see the token.

Every peer started from then on gets the token. Peers that are already running need to be stopped and started again. Repeat the steps when the token expires after a year.

- Without the token, starting a Podman peer with `claude-sdk` is refused with a message that names these steps.
- The peer image already has `claude`. A new peer that uses `claude-sdk` downloads the Agent SDK when it starts, which needs internet.
- Every `claude` you start from that shell uses the token too, instead of its stored login.

> **Warning:** Treat the token like a password. Do not commit it, put it in Pi's settings files, or paste it into a chat. pi-config passes it to every Podman peer you start, whatever provider the peer uses, and anything that runs in a peer can read it and use your plan until it expires.

## Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `PI_CLAUDE_SDK_BINARY` | `claude` on `PATH` | Full path of another `claude` |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | Passed on, for a login kept in another folder |
| `CLAUDE_CODE_OAUTH_TOKEN` | — | Your token from `claude setup-token`, used instead of the login. Optional on your machine, required in Podman peers. pi-config never creates or saves it |
| `PI_LOG_CLAUDE_SDK` | `info` | Level of `~/.pi/logs/claude-sdk/` (`debug`, `info`, `warn`, `error`, `off`) |

## Limits

- Pi's temperature and maximum output length settings have no effect here.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| No `claude-sdk` models | Run `claude auth status`. `loggedIn` must be `true`, and `authMethod` must be `claude.ai` or `oauth_token`. Check that `claude_sdk_enabled` is not `false` |
| Still none | Read the newest file in `~/.pi/logs/claude-sdk/`; it says why the provider stayed off, for example a failed download |
| "Run claude auth login" | The login expired: sign in again. If you use a token, [create a new one](#sign-in-with-a-token) |
| "claude-sdk needs CLAUDE_CODE_OAUTH_TOKEN" when starting a peer | [Sign in with a token](#sign-in-with-a-token) |
| No `claude-sdk` models inside a peer | The token was not set when Pi started, or it has expired. Create and set a new one, then start the peer again |
| No plan limits in the status line | With a token they appear after the first answer. Otherwise read the newest file in `~/.pi/logs/pi-ws-plan-limits/` |
| Usage limit message | Your plan's limit is reached. Wait for the reset or choose another provider |
