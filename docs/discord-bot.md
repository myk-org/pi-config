# Discord Bot

The pidash daemon can log in to Discord and act as a remote control for your Pi sessions: pick a session, send prompts and attachments, answer the agent's questions with buttons, and watch the turn stream back. There is no separate Discord service — the bot runs inside the pidash daemon and stays off unless a bot token is present.

## Prerequisites

- A running pidash daemon (`/pidash start`) — see [Using the Web Dashboard](using-the-web-dashboard.html)
- A Discord bot application with a token, and the **Message Content Intent** enabled
- The invite permissions: `Send Messages`, `Read Message History`, `Add Reactions`,
  and for threads/board `Create Public Threads` + `Send Messages in Threads`.
  For [Dedicated server channel-per-session mode](#dedicated-server-channel-per-session-mode),
  also grant `Manage Channels` (plus `Manage Roles` if you want private per-channel overwrites;
  the bot degrades gracefully without `Manage Roles`).
  Reaction intents (`⏹ 🔁 🗑`) are **not** portal toggles — the bot requests them in
  code; only *Message Content* is a privileged intent you must switch on
- The bot invited to your server with the `application.commands` scope if you want slash commands there
- Optional: a **dedicated server** (`DISCORD_GUILD_ID`) for automatic text-channel-per-session mode,
  or a **forum channel** for `/board` (see [Forum session board](#forum-session-board))

## Setup

### 1. Credentials

```env
# ~/.pi/discord.env
DISCORD_BOT_TOKEN=MTE...your.token.here...
DISCORD_ALLOWED_USERS=123456789012345678
```

`DISCORD_ALLOWED_USERS` is a comma-separated list of Discord user IDs.

**The bot fails closed.** If the allowlist is empty it refuses to start and says so in the log, because a token without an allowlist used to mean "anyone who can DM the bot controls your agent". If you genuinely want open access, set:

```env
DISCORD_ALLOW_ALL=true
```

Both `~/.pi/discord.env` and `~/.pi/discord-state.json` are tightened to `0600` on startup — they hold a token and your user IDs.

| Variable | Default | Meaning |
|---|---|---|
| `DISCORD_BOT_TOKEN` | — | Enables the bot. Without it the integration stays off. |
| `DISCORD_ALLOWED_USERS` | empty | Comma-separated Discord user IDs allowed to control sessions. |
| `DISCORD_ALLOW_ALL` | `false` | Open access without an allowlist. Only for a bot nobody else can reach. |
| `DISCORD_PROMPT_TTL_MS` | `600000` | How long a pending agent question waits before expiring (min 30s, max 24h). |
| `DISCORD_FORUM_CHANNEL_ID` | unset | Forum channel used by `/board`. Unset leaves `/board` inactive with an instruction, nothing else changes. |
| `DISCORD_GUILD_ID` | unset | Enables dedicated server channel-per-session mode pinned strictly to this guild ID. Unset keeps DM + `/board` behavior unchanged. |
| `DISCORD_CATEGORY_ID` | unset | Optional single-category override for all active session channels. When unset, the bot creates one collapsible category per project (matching PiDash). |
| `DISCORD_ARCHIVE_CATEGORY_ID` | unset | Optional category ID for archived session channels (auto-creates/reuses `Pi Archive` when unset and cleanup is `archive`). |
| `DISCORD_ASK_CHANNEL_ID` | unset | Optional channel ID override for the dedicated `#ask-user` interactive prompts channel (auto-creates/reuses `#ask-user` when unset in guild mode). |
| `DISCORD_PR_CHANNEL_ID` | unset | Optional channel ID override for the dedicated `#pr-ready` Status Page PR alert channel (auto-creates/reuses `#pr-ready` at position 1 below `#ask-user` when unset in guild mode). |
| `DISCORD_PR_ALERTS` | `true` (guild mode) | Enables automatic `#pr-ready` alerts from the local Status Page hub in guild mode. Set to `0` or `false` to disable. |
| `DISCORD_CHANNEL_CLEANUP` | `delete` | Disconnect lifecycle policy in guild mode: `delete` (default when unset), `archive`, or `keep` (invalid values warn and fall back safely to `archive`). |
| `PIDASH_DISCORD_ENV_FILE` | `~/.pi/discord.env` | Where the credentials are read from. |
| `PIDASH_DISCORD_STATE_FILE` | `~/.pi/discord-state.json` | Where watches, threads, guild channel mappings and remembered prompts are kept (`0600`). |

### 2. Restart the daemon

```text
/pidash restart
```

Credentials are read at startup only.

## Picking a session

| Command | What it does |
|---|---|
| `/sessions` | Paginated, ephemeral list of active sessions with buttons to watch one |
| `/watch session:<name>` | Watch a session by name, with autocomplete |
| `/status` | The watched session's model, branch, state and cwd |
| `/stop` | Interrupt the running turn |

`/sessions` is **ephemeral** — session names, branches and models are yours, not the channel's. Lists paginate 20 at a time, and the buttons never exceed Discord's five-row limit (the old bot produced six rows and Discord rejected the whole message once you had more than 20 sessions).

In a server, watching a session **creates a thread** named after it, so each session keeps its own history and several people can watch different sessions without sharing one stream. In DMs — or if thread creation fails — it falls back to the DM channel.

## From a phone

Commands work **in a DM** as well as in a server — the bot registers them with the
`BotDM` and `PrivateChannel` contexts, and as a user-installable app an allowed
user can add PI without an admin. No server is required for a one-handed workflow.

`/status` is rendered as a card (session, state, model, branch, cwd, image
capability) with **link buttons**. Links point at the machine's LAN address and
are only offered when a phone can actually reach them — the dashboard listens on
all interfaces, while the diff viewer binds `127.0.0.1`, so its button is omitted
rather than being a dead link.

**React to a bot message** instead of typing — one tap, no keyboard:

| Reaction | Action |
|---|---|
| ⏹ or 🛑 | stop the watched session's current turn |
| 🔁 | resend the last prompt for that session (kept in the state file, capped at 4 000 chars) |
| 🗑 | delete the bot message |

A reaction on a message that does not belong to any watched session does nothing,
and an unrecognised emoji is ignored. The bot already requests the reaction
intents; the only portal toggle involved is *Message Content*.

**Right-click or long-press any message → Apps → "Ask PI about this"** sends that
message to the watched session as a prompt. A stack trace or a log line in any
channel becomes the task, without copying it.

Files you send are also copied into `<session cwd>/.pi/tmp/discord-inbox/`, and the
prompt carries the path — so the agent can open, re-read or move what your phone
uploaded with its normal file tools instead of receiving an opaque blob.

A reply **notifies once**, when it starts: the first message is sent normally and
every later delta arrives as a silent edit, so a long turn never buzzes per chunk.

## Forum session board

A Discord **forum channel** turns threads into titled posts. `/board` uses one as a
per-session home, so sessions stop competing for a single scrolling chat:

```text
# pi-sessions            ← forum channel
  ├─ pi-config          (post body: the session cwd)
  ├─ mtv-api-tests
  └─ rootcoz
```

Setup:

1. Create a **forum** channel (not a text channel) in your server, e.g. `pi-sessions`
2. Give the bot **Create Public Threads** and **Send Messages in Threads** there
3. Enable Developer Mode → right-click the channel → **Copy Channel ID**
4. Add it to `~/.pi/discord.env` and restart the bot:

```env
DISCORD_FORUM_CHANNEL_ID=123456789012345678
```

Then:

```text
/board
```

It creates one post per active session that does not have one (title = session
name, body = the cwd), and replies with a picker. Choosing a session opens its post
and makes it your watch target, so that session's output lands there. The session
id is stored in the post's topic, so re-running `/board` reuses posts instead of
duplicating them.

The bot **never creates channels** unless `DISCORD_GUILD_ID` is set: with no `DISCORD_FORUM_CHANNEL_ID`, `/board`
replies with that instruction and nothing else is affected.

## Dedicated server channel-per-session mode

Set `DISCORD_GUILD_ID` in `~/.pi/discord.env` to turn a Discord server into an automatic channel-per-session workspace where every top-level Pi session gets its own live text channel.

### Step-by-step setup

1. **Create a dedicated private Discord server and copy its Server ID:**
   - In the Discord client, click **+** (Add a Server) → **Create My Own** → **For me and my friends** and name it (for example, `Pi Sessions`).
   - Enable **Developer Mode** under **User Settings → Advanced → Developer Mode**.
   - Right-click the new server icon in the left rail and click **Copy Server ID** — this value is your `DISCORD_GUILD_ID`.

2. **Keep the bot private in the Discord Developer Portal (recommended):**
   - Open your application in the [Discord Developer Portal](https://discord.com/developers/applications).
   - Go to the **Installation** tab, set **Install Link** to **None** (and uncheck **User Install** if keeping the bot server-only), then save changes.
   - Go to the **Bot** tab, toggle **Public Bot** **OFF** so nobody else can invite your bot, and switch **Message Content Intent** **ON** under **Privileged Gateway Intents**. Save changes.

3. **Invite the bot to your server with the exact scopes and permissions:**
   - Go to **OAuth2 → URL Generator**.
   - Under **Scopes**, select `bot` and `applications.commands`.
   - Under **Bot Permissions**, select:
     - `Manage Channels` *(required — creates categories and per-session channels, moves channels to archive, and handles `/cleanup`)*
     - `View Channels`
     - `Send Messages`
     - `Send Messages in Threads`
     - `Read Message History`
     - `Add Reactions`
     - `Embed Links`
     - `Attach Files`
     - `Create Public Threads` *(recommended — enables nested read-only subagent threads under parent session channels; degrades gracefully to compact start/finish lines in the parent channel if omitted)*
     - `Manage Threads` *(recommended — lets the bot auto-archive completed subagent threads cleanly out of the sidebar)*
     - `Manage Roles` *(optional — only needed when sharing the server with other members so newly created channels can apply `@everyone` deny overwrites; without it, the bot logs a warning and creates channels without overwrites)*
   - Open the generated URL in your browser and authorize the bot into your dedicated server.

4. **Configure `~/.pi/discord.env` and restart PiDash:**

   ```env
   DISCORD_BOT_TOKEN=MTE...your.token.here...
   DISCORD_ALLOWED_USERS=123456789012345678
   DISCORD_GUILD_ID=987654321098765432
   # Optional overrides (auto-created as per-project categories, "Pi Archive", "#ask-user", and "#pr-ready" when unset)
   # DISCORD_CATEGORY_ID=
   # DISCORD_ARCHIVE_CATEGORY_ID=
   # DISCORD_ASK_CHANNEL_ID=
   # DISCORD_PR_CHANNEL_ID=
   # DISCORD_PR_ALERTS=true
   # Lifecycle on disconnect: delete (default) | archive | keep
   DISCORD_CHANNEL_CLEANUP=delete
   ```

   Restart the daemon so the bot loads the updated file:

   ```text
   /pidash restart
   ```

### How guild channel mode works

By default (when `DISCORD_CATEGORY_ID` is unset), Discord mirrors PiDash's full 3-level hierarchy — collapsible project categories, top-level sessions and COMS peers as text channels, and live read-only async/sync subagents as nested Public Threads:

```text
# ask-user                               ← dedicated mirrored interactive prompts & approvals (position 0)
# pr-ready                               ← dedicated Status Page merge-ready PR alerts (position 1)
▾ pi-config                              ← Level 1: collapsible project category
  # pi-config                            ← Level 2: main repo session (pinned first at position 0)
    ├─ git-expert · Push fixes           ← Level 3: read-only Public Thread (live subagent)
    └─ worker · Status digest            ← Level 3: read-only Public Thread (live subagent)
  # issue-1810-discord-server-channels   ← Level 2: linked worktree session
  # pr-1807-cwd-boundary                 ← Level 2: supervised COMS peer (cname)
    └─ test-runner · unit tests          ← Level 3: read-only Public Thread (peer's subagent)
▾ rootcoz
  # rootcoz
```

- **Per-project categories & empty cleanup:** The project name comes from `projectRoot` basename → `projectSlug` / `comsProject` last segment → `cwd` (stripping `.worktrees/...` and ignoring Podman `/sandboxes/.../workspace`). When deleting or archiving removes the last channel from an auto-created project category (or after migrating channels out of the legacy `Pi Sessions` category), the empty category is removed automatically (explicit `DISCORD_CATEGORY_ID` overrides and `Pi Archive` when configured via `DISCORD_ARCHIVE_CATEGORY_ID` are never deleted). Set `DISCORD_CATEGORY_ID` if you prefer all active sessions inside one flat category instead.
- **Unambiguous PiDash/COMS channel names & 1:1 ordering:** Discord mirrors PiDash's exact sidebar ordering: `#ask-user` pinned at the top of the server (`position: 0`), active project categories sorted alphabetically (`a.name.localeCompare(b.name)`), and inside each category main non-peer sessions pinned first alphabetically (`position: 0`) followed by linked worktrees and COMS peers alphabetically (position updates are only sent when out of order). Channel names come strictly from PiDash / COMS identity — never git branch names (`#main`/`#stage`), never the first user prompt text, and never Podman sandbox `#workspace`:
  1. COMS peer (`supervisedPeer` or distinct `comsName`): `#<comsName>` (e.g. `#pr-1807-cwd-boundary`)
  2. Linked worktree under `.worktrees/<wt>`: `#<wt>` (e.g. `#issue-1810-discord-server-channels`)
  3. Main session: `#<comsName>` or `#<projectName>` (e.g. `#pi-config`, `#rootcoz`).
  Collisions inside the same category receive a short deterministic hash suffix.
- **Lazy per-turn Work Threads for tool calls:** In guild session channels, the main channel stays clean conversation only (user prompts, assistant replies, and interactive prompt cards). Intermediate tool calls (`🔧 ...`, deduplicated across `tool_call` and `tool_execution_start` so each invocation logs once) are routed into a Public Thread lazily created on the **first** tool call of a turn (0-tool turns create no empty thread). The Work Thread attaches directly to the turn's prompt message when available, or opens from a compact `⚙️ Working...` starter message that updates to `⚙️ Done (N tool calls)` when the turn finishes. Each new turn gets a fresh thread. If `Create Public Threads` is unavailable or Discord errors, the bot logs a warning and falls back cleanly to inline tool lines (DM mode stays inline because Discord DMs do not support threads).
- **Silent Session Header & history backfill:** When a session channel is newly created or found empty (0 messages), the bot silently posts (`SuppressNotifications`) a PiDash-style Session Header Card (`project`, `branch`, `model`, `cwd`, `state`) followed by the last 10 recent user/assistant conversation turns so you immediately see context. Existing non-empty channels are never re-backfilled on restart.
- **Nested read-only subagent threads (excluding Dream):** Live subagent children (`subagentChild`) attach as Discord Public Threads (`<agent> · <name>`) under their parent session channel, stream compact read-only progress (tool calls and final status), and auto-archive when finished. Background Dream workers (`Dream` / `disablePidash`) are skipped so memory dreaming never spams threads. Posting in a subagent thread replies that it is read-only and never forwards a prompt. If `Create Public Threads` is missing, the bot logs a warning once and falls back to posting a single compact start/finish status line in the parent channel.
- **Restart rediscovery & re-homing:** Each channel's topic stores `pi-session:<sessionId> | cwd:<cwd>` (plus persisted mappings in `discord-state.json`) so daemon restarts rediscover existing channels without duplicates, move reconnected channels back into their project category, pin main sessions first, and rename stale slugs (`#main`, `#stage`, prompt slugs) within Discord's 2-renames-per-10-minute rate limit.
- **Direct channel routing (no `/watch` required):** Messages, attachments, slash commands (`/status`, `/stop`, `/model`, `/thinking`, `/compact`, `/tasks`, `/async`, `/cron`, `/coms`), reactions (`⏹`/`🛑`/`🔁`/`🗑`), streaming replies, tool announcements, and interactive `ask_user`/approval prompts route directly inside each session's channel. `DISCORD_ALLOWED_USERS` fail-closed authorization still applies to every message and interaction.
- **Private channels by default:** When `DISCORD_ALLOWED_USERS` is configured (and `DISCORD_ALLOW_ALL` is false), newly created and reused channels deny `@everyone` `ViewChannel` and allow the bot plus each allowed user ID. If the bot lacks `Manage Roles`, it logs a warning and creates channels without overwrites.
- **Reconnect grace window & cleanup modes:** On session disconnect, a 15-second grace timer avoids channel flicker during `/reload`. When the timer expires, `delete` (default) removes the channel (and sweeps leftover non-live `pi-session:` channels in `Pi Archive` on startup, removing an emptied default `Pi Archive` category), `archive` moves the channel to `Pi Archive` (pruning oldest non-live archived Pi channels before hitting Discord's 50-channels-per-category limit), and `keep` leaves it in place. Reconnecting an archived session moves its channel back to its project category.
- **Dedicated `#ask-user` channel (focused notifications & cold-start parity):** On startup in guild mode, the bot automatically creates or reuses a private top-level `#ask-user` text channel (or uses `DISCORD_ASK_CHANNEL_ID`), identified by topic marker `pi-ask-user` and never archived or deleted on disconnect or `/cleanup`. Every interactive prompt (`ask_user` confirm/select/input, dangerous-command approvals, `outside_cwd_access` prompts) from any running top-level session is mirrored to **both** the session's own channel and `#ask-user` (prefixed with `<@userId>` mentions for valid snowflake IDs in `DISCORD_ALLOWED_USERS` plus `[<project> / #<channel>]` and a clickable `<#channelId>` jump link) — even on a cold start before you have opened any channel or run `/watch`. Only the `#ask-user` copy sends `@mention` (`allowedMentions: { parse: [], users }` on send only; never on the session-channel copy and never on settlement edits) so Discord fires mobile push notifications without double-pinging or expanding untrusted `@everyone`/`@here` text. Answering via buttons/dropdown/modal in either channel, cancelling, expiring, or answering in the TUI resolves the prompt once and immediately disables controls on both messages (`✅ Answered`, `❌ Cancelled`, `⏱ Expired`, `✅ Answered in TUI`). Plain text typed in `#ask-user` never hijacks a session.
  - **Recommended Discord notification setup:** Mute your project categories (or the whole server) so streaming output stays quiet, and set `#ask-user` notifications to **All Messages** so your phone only pings when an agent needs your decision or approval.
- **Dedicated `#pr-ready` channel (Status Page merge-ready alerts):** When `DISCORD_PR_ALERTS` is enabled (default `true` in guild mode; set `0` or `false` to disable), the bot creates or reuses a private top-level `#pr-ready` text channel (or uses `DISCORD_PR_CHANNEL_ID`) pinned at `position: 1` right below `#ask-user` with topic marker `pi-pr-ready`, protected from `/cleanup`, archive sweeps, and session deletion identically to `#ask-user`. When `DISCORD_ALLOWED_USERS` is restricted (`DISCORD_ALLOW_ALL` is false), `#pr-ready` fails closed if private permission overwrites cannot be applied (requires `Manage Roles`) rather than posting PR metadata to a non-private channel. The bot polls the local Status Page hub (`GET /repos.json` plus each repo's `status.json`, failing soft when Status Page is stopped) and posts a green Embed with `<@userId>` mobile push mentions (`allowedMentions: { parse: [], users }`), repo name, PR `#number` + title, clickable GitHub PR link, Qodo/CI/E2E summary, and Discord `<t:UNIX:R>` relative timestamp whenever a PR transitions into `merge_ready === true`. Alerts are deduplicated by `repo#prNumber@headSha` in `discord-state.json` so daemon restarts never spam duplicates. When an alerted PR is merged or drops out of ready (new commits, conflict, failing checks, or closed), the bot edits the posted message in place silently (`allowedMentions: { parse: [], users: [] }`, never re-pinging) to mark it **Merged** or **Updated / no longer ready**.
- **On-demand cleanup & PiDash visibility:** Run `/cleanup` inside the configured server (rejected in DMs and other servers) to delete archived Pi session channels immediately (`#ask-user` and `#pr-ready` are always protected). PiDash exposes sanitized read-only Discord mode, `#ask-user` metadata (`askChannelId`, `askChannelName`), `#pr-ready` metadata (`prChannelId`, `prChannelName`, `prAlertsEnabled`), channel mappings (`projectName`, `categoryId`, `channelId`, `channelName`, `status`), and nested subagent threads (`mappedSubagents`) on loopback `GET /api/discord` (channel/guild IDs redacted for remote LAN callers) and in a collapsible **Discord** section (with Copy button) at the bottom of the PiDash sidebar.

## Sending prompts

Once you are watching a session, the bot's thread or DM behaves like the Pi prompt:

- plain text is forwarded as a prompt
- attachments are handled per type (see below)
- `/stop` also works as a plain DM message

When no watch or channel identity resolves, messages, message-menu prompts and
session commands use the connected session with the most recent activity,
excluding sessions claimed by another Discord user. Explicit thread identities,
channels whose target session died, and ambiguous shared-channel routes do not
fall back. Message-menu prompts and ordinary active-fallback prompts keep your
watch unchanged and establish a reply subscription for the selected session. If
the existing destination is missing or unavailable, the bot opens a private DM
before forwarding the prompt. If that DM cannot be opened, the prompt is not
sent. These private session subscriptions survive bot restarts. Availability
checks cannot prevent permission changes after forwarding. A transient session
disconnect does not erase your saved watch. Sending a DM does not move an
existing session output destination out of its retained thread/channel; new
fallback subscriptions without an available destination use the private DM.

Guild answers, `/cancel` and `/dismiss` only address prompts belonging to that
channel or thread (never an active-fallback session) and refuse when multiple
sessions are asking there; failed dismissals leave fallback prompt targets
reachable. DMs still dismiss the newest pending question.

## Answering the agent

Questions arrive with **attached controls**: approve/deny buttons for a confirm,
a dropdown for a choice, and an **Answer** button that opens a modal (multi-line,
paste-friendly) for free text. Typed replies still work — `yes`/`no`, a number,
the option text, or `/cancel` — but you should not have to type when a button
will do.

- **confirm prompts** (including dangerous-command approvals) get **Approve** / **Deny** buttons, and you can also reply `yes` / `no`
- **select prompts** get a dropdown, and you can also reply with `1`…`N`, the option text, or an unambiguous prefix
- **input prompts** get an **Answer** button that opens a modal; typing the reply also works

Any prompt can be dismissed with `/cancel`. Multi-line approval prompts (including dangerous-command prompts with fenced shell command blocks) are delivered in full — bolding only the session header line so fenced code blocks and explanations render cleanly — and split across Discord's 2,000-character message limit while keeping code fences balanced. A prompt that is not answered **expires after 10 minutes** instead of silently consuming your next message, and pending prompts are never written to disk — a restart cannot leave one waiting.

## What you see while it works

- assistant output is posted as one message **edited as it streams** (throttled), rather than only arriving when the turn ends
- every tool call is announced (`🔧 bash — cargo test`), so a long command does not look like a hang
- messages sent from the TUI are echoed once; prompts you sent from Discord are not echoed back to you
- `/notify on` sends a DM when a turn finishes in a session you are *not* watching, with a Watch button — useful when Discord is your monitor rather than your remote

## Other commands

| Command | What it does |
|---|---|
| `/compact` | Compact the watched session's context |
| `/board` | Forum session board — opens a thread per session (`DISCORD_FORUM_CHANNEL_ID`) |
| `/cleanup` | Delete archived Pi session channels in the configured Discord server (`DISCORD_GUILD_ID`) |
| `/disconnect` | Stop watching everything — clears the watch, its threads and pending questions |
| `/model [value]` | Open a **model picker** (your current provider first), or switch directly by id |
| `/thinking [value]` | Show or set `off`…`max` |
| `/async` | Background async agents, with Stop buttons |
| `/cron` | Scheduled cron jobs, with Stop buttons |
| `/tasks` | Task list of the watched session |
| `/coms` | Coms peers of the watched session's project |
| `/memory` | Memory status of the watched session |
| `/diff` | Link to the session's diff viewer |
| `/file path:<rel>` | Send a file from the session's working directory |

`/file` is confined to the session cwd — `..` and absolute paths are refused, since this is a chat command, not a file server. Files up to 8MB are sent as attachments in a private interaction reply, not uploaded to the guild channel or a stored watch destination. A stored watch is not required when an active session can be resolved.

## Attachments from Discord

| Kind | Behaviour |
|---|---|
| Images ≤ 8MB | forwarded to the agent as images — **only if the watched session's model accepts image input**; otherwise you are told they were not sent. A copy is written to `<session cwd>/.pi/tmp/discord-inbox/` and the prompt names the path |
| Text-like files ≤ 100KB | inlined into the prompt, and also saved to the inbox so the agent can read or move it |
| Larger or binary files | named in the prompt, with the reason they were not included |

The image cap matters: the previous version had no limit and base64'd any image into memory and over the websocket.

## Troubleshooting

- **Bot never comes online:** `DISCORD_BOT_TOKEN` missing, or the allowlist is empty and `DISCORD_ALLOW_ALL` is not set — the log states which. Run `/pidash restart` after editing the file.
- **"Not authorized." in DM:** your ID is not in `DISCORD_ALLOWED_USERS`. You get exactly one reply, then silence.
- **Slash commands missing in a server:** commands are registered globally and per guild at startup, and again whenever the bot joins a guild; if they are still missing, check the `application.commands` invite scope.
- **"Not watching any session":** run `/sessions` or `/watch` first.
- **A prompt stalls:** it expires after 10 minutes; answer with the buttons or `/cancel` and retry.
- **No streaming edits:** very short turns are posted once at the end rather than edited mid-flight.
- **"The application did not respond":** the daemon (and the bot inside it) is not running — start it with `/pidash start`. Check `~/.pi/logs/pidash-discord/<session>/main.log` for `bot connected`.
- **"This command is outdated":** your Discord client cached an older command definition. The bot only re-registers commands when their definitions change, so this clears after the client refreshes — restarting the Discord app forces it.
- **`/board` says no board is configured:** `DISCORD_FORUM_CHANNEL_ID` is not set, or the id is not a forum channel.
- **Reaction shortcuts do nothing:** the bot lacked the `Add Reactions` permission in that channel, or the message is not one of the bot's own.

## Related Pages

- [Chat Clients (Signal, Telegram, …)](chat-clients.html) — the shared adapter contract this bot implements
- [Using the Web Dashboard](using-the-web-dashboard.html)
- [Daemon & Websocket Networking](daemon-and-websockets.html)
- [Running Background Agents and Scheduled Tasks](async-agents-and-cron.html)
- [Inter-Agent Communication Network](inter-agent-communication.html)
