# Codex Provider

Use the Codex models of your ChatGPT plan in Pi. The provider starts the `codex` you installed and signed in to, through its official [app-server](https://developers.openai.com/codex/app-server) interface.

> **Note:** The provider is named `codex-acp`. The interface itself is OpenAI's own protocol, not the Agent Client Protocol, so you need no ACP adapter.

## Prerequisites

- `pi` installed and working
- `codex` ([Codex CLI](https://developers.openai.com/codex/cli)) on `PATH`, in a current version
- A ChatGPT plan that includes Codex, signed in with `codex login`

The provider is part of pi-config, so there is nothing to install. Without `codex`, it stays off.

## Quick Example

```bash
codex login
pi --model codex-acp/gpt-6-luna
```

Or start `pi` as usual and pick a model under `codex-acp`.

- **First start:** The models appear a moment after Pi starts, and a message tells you.
- **Later starts:** The models are there at once. Pi updates the list in the background.
- **Signing in while Pi is open:** After `codex login`, the models appear in the open session within about a minute.
- **Signing out:** After `codex logout`, the next new or resumed session removes the models and tells you so. They come back when you sign in again.

To turn the provider off, set [`codex_acp_enabled`](configuration.html) to `false`.

## Models

The list comes from your `codex`, so it shows what your plan offers and changes with it:

```bash
pi --list-models codex-acp
```

Use `codex-acp` with one of these ids wherever a setting takes a provider/model pair, such as [agent overrides](configuration.html). Pi's thinking levels map to the reasoning efforts of the model. A level the model does not have is not offered.

## How it works

1. When Pi starts, the provider offers the models it knows from the last start. In the background it asks `codex` whether you are signed in with ChatGPT, and reads the current model list. No prompt is sent.
2. The first message starts one `codex app-server` process, which stays for the session. Later requests send only what is new, so OpenAI's prompt cache keeps working.
3. The model gets Pi's system prompt and Pi's tools. Your global and project skills are part of that prompt, and agents run through Pi's `subagent` tool, as with any other provider. Codex's own tools, `AGENTS.md` handling, hooks, plugins, apps, and compaction are off. Every tool call runs in Pi, with Pi's checks and display.
4. After a compaction, a branch, or a resumed session, the earlier conversation goes into a new Codex thread. Codex does not save these threads in its history.

## Your account and OpenAI's terms

- You sign in with `codex` itself. On your machine, the provider never reads, stores, or sends your credentials. For [Podman peers](#podman-peers), pi-config copies your login.
- Usage counts against your plan's limits. The prices Pi shows are what the same tokens would cost on the API, not a bill.
- Only a ChatGPT login is used. `OPENAI_*` variables and `CODEX_API_KEY` are not passed on, and with an API key login the provider stays off, so requests cannot end up on a paid API account by accident.

What OpenAI's documentation says about this, as of December 2026:

- Local and open-source applications that use the login of Codex app-server can continue to do so. It was never permitted for commercial or hosted services ([Codex app-server, "Auth endpoints"](https://developers.openai.com/codex/app-server)).
- OpenAI recommends that such applications move to [Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source), where each application gets a permission of its own. This provider does not use it yet, because it does not document a way to read the plan limits.

These rules can change. Read OpenAI's pages before you rely on this. For shared, hosted, or commercial use, use an API key with Pi's `openai` provider.

## Context window

A ChatGPT plan starts every model with a smaller window than the API: 272K tokens for most models, 500K for some. Pi shows this size and compacts the session before it is full.

To use the largest window the plan allows, set [`codex_acp_long_context`](configuration.html#codex_acp_long_context) to `true` and run `/reload`. Every `codex-acp` model then has about 828K tokens. The 1M window of the API is not available on a plan.

Input above 272K tokens is priced higher, so long sessions can use up the plan faster.

## Plan limits

While a session uses a `codex-acp` model, the TUI status line and the PiDash InfoBar show how much of your plan is used, for example `Codex 5h 12% · week 3%`. Hover over it (TUI) or click it (PiDash) to see when each limit resets. The colour changes from 80%.

To go on by itself when the plan is used up, turn on [`auto_resume_after_limit`](configuration.html#auto_resume_after_limit).

The values come with every answer. While a `codex-acp` session is connected, `pi-ws-server` also asks the `codex` on its machine every 5 minutes, so the value includes what you use elsewhere. This sends no prompt and uses no tokens. Sessions share a value only when they are signed in with the same account. The values stay when you `/reload`.

## Podman peers

[Podman peers](inter-agent-communication.html), local and remote, can use `codex-acp` without a setup: their image has `codex`, and each new peer gets a copy of your login.

- The copy cannot renew itself. The key for that works only once, so a second user of it would sign you out. Your own login is never affected.
- The copy works for 2 to 10 days, as long as your login on the host has left before `codex` renews it. After that, the peer asks to be started again, which gives it a new copy.
- Without a login on the host, or when it has expired, starting a `codex-acp` peer is refused with a message. Other peers start as usual.
- With `codex_acp_enabled: false`, nothing is copied.

> **Warning:** Every Podman peer you start gets the copy, whatever provider it uses, and so does the machine of a remote peer. Anything that runs in the peer can read it and use your plan until it expires.

## Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `PI_CODEX_BINARY` | `codex` on `PATH` | Full path of another `codex` |
| `CODEX_HOME` | `~/.codex` | Passed on, for a login kept in another folder |
| `PI_CODEX_ACP_ENABLED` | `true` | Same as the `codex_acp_enabled` setting |
| `PI_CODEX_ACP_LONG_CONTEXT` | `false` | Same as the `codex_acp_long_context` setting |
| `PI_LOG_CODEX_ACP` | `info` | Level of `~/.pi/logs/codex-acp/` (`debug`, `info`, `warn`, `error`, `off`) |

## Limits

- Pi's temperature and maximum output length settings have no effect here.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| No `codex-acp` models | Run `codex login status`. It must say that you are logged in using ChatGPT. Check that `codex_acp_enabled` is not `false` |
| Still none | Read the newest file in `~/.pi/logs/codex-acp/`; it says why the provider stayed off |
| "This codex would add its own tools and rules" | Your `codex` is too old. Update it, then run `/reload` |
| "Run codex login" | The login expired: sign in again |
| "Stop this peer and start it again" | The peer's copy of the login expired |
| "codex-acp cannot be used" when starting a peer | Run `codex login` on the host, or start `codex` once if the login has expired |
| No `codex-acp` models in a peer | The peer was started before you signed in, or `codex` could not be downloaded when the image was built. Start the peer again |
| No plan limits in the status line | Read the newest file in `~/.pi/logs/pi-ws-plan-limits/` |
| "Usage limit reached" | Your plan's limit is reached. Wait for the reset or choose another provider |
