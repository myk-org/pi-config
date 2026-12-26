# Discord Bot

The pidash daemon runs a built-in Discord bot in **dedicated server channel-per-session mode** (`DISCORD_GUILD_ID` required): every top-level Pi session gets its own private text channel grouped under collapsible per-project categories, tool calls live in lazy per-turn Work Threads, subagents stream in nested read-only Public Threads, interactive prompts mirror to `#ask-user`, and Status Page merge-ready PR alerts post to `#pr-ready`. There is no separate Discord service — the bot runs inside the pidash daemon and stays off unless `DISCORD_BOT_TOKEN`, `DISCORD_GUILD_ID`, and `DISCORD_ALLOWED_USERS` (or `DISCORD_ALLOW_ALL=true`) are configured.

The bot consumes `pi-ws-server` directly (`/ws/client` + `/api/*`, honoring `PI_WS_URL`, `PI_WS_LOCKFILE`, `PI_WS_PORT`, `PI_WS_BIND`, and `PI_WS_TOKEN`) with zero PiDash WebSocket fallback, silently hydrates replayed transcript state, suppresses top-level channels for `subagentChild` sessions, deduplicates active threads, and can run standalone (`node --import tsx scripts/pidash-discord.ts`) even when `pidash-server` is stopped. See [Daemon & Websocket Networking](daemon-and-websockets.html).

## Prerequisites

- A running pidash daemon (`/pidash start`) — see [Using the Web Dashboard](using-the-web-dashboard.html)
- A **dedicated private Discord server** and its Server ID (`DISCORD_GUILD_ID`)
- A Discord bot application with a token and **Message Content Intent** enabled
- The bot invited to your dedicated server with the `bot` and `applications.commands` scopes and required server permissions (see [Setup](#setup))
- Reaction intents (`⏹ 🔁 🗑`) are **not** portal toggles — the bot requests them in code; only *Message Content* is a privileged intent you must switch on

## Setup

### 1. Create a dedicated private Discord server

1. In the Discord client, click **+** (Add a Server) → **Create My Own** → **For me and my friends** and name it (for example, `Pi Sessions`).
2. Enable **Developer Mode** under **User Settings → Advanced → Developer Mode**.
3. Right-click the new server icon in the left rail and click **Copy Server ID** — this value is your `DISCORD_GUILD_ID`.
4. Right-click your own username and click **Copy User ID** — this value goes in `DISCORD_ALLOWED_USERS`.

### 2. Keep the bot private in the Discord Developer Portal

1. Open your application in the [Discord Developer Portal](https://discord.com/developers/applications).
2. Go to the **Installation** tab, set **Install Link** to **None** and uncheck **User Install** (the bot operates strictly as a guild-installed app in your dedicated server), then save changes.
3. Go to the **Bot** tab, toggle **Public Bot** **OFF** so nobody else can invite your bot, and switch **Message Content Intent** **ON** under **Privileged Gateway Intents**. Save changes.

### 3. Invite the bot to your dedicated server

1. Go to **OAuth2 → URL Generator**.
2. Under **Scopes**, select `bot` and `applications.commands`.
3. Under **Bot Permissions**, select:
   - `Manage Channels` *(required — creates per-project categories and session channels, moves channels to archive, and handles `/cleanup`)*
   - `View Channels`
   - `Send Messages`
   - `Send Messages in Threads`
   - `Read Message History`
   - `Add Reactions`
   - `Embed Links`
   - `Attach Files`
   - `Create Public Threads` *(recommended — enables lazy per-turn Work Threads and nested read-only subagent threads; degrades gracefully on transient errors)*
   - `Manage Threads` *(recommended — lets the bot auto-archive completed per-turn Work Threads and subagent threads cleanly out of the sidebar)*
   - `Pin Messages` *(recommended — lets the bot pin each session's live Session Header Card; Discord split `Pin Messages` into its own permission toggle separate from `Manage Messages`, so enable `Pin Messages` directly; fails soft if missing)*
   - `Manage Roles` *(optional — only needed when sharing the server with other members so newly created channels can apply `@everyone` deny overwrites; without it, the bot logs a warning and creates channels without overwrites)*
4. Open the generated URL in your browser and authorize the bot into your dedicated server.

#### Updating permissions on an existing server (without re-inviting)

If the bot is already in your server and you need to grant missing permissions without generating a new invite link: open **Server Settings → Roles**, select the bot's managed role, switch to the **Permissions** tab, enable `View Channels`, `Manage Channels`, `Manage Roles`, `Send Messages`, `Send Messages in Threads`, `Create Public Threads`, `Manage Threads`, `Embed Links`, `Attach Files`, `Read Message History`, `Manage Messages`, `Pin Messages`, and `Add Reactions`, then click **Save Changes**.

### 4. Configure credentials

```env
# ~/.pi/discord.env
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
# Optional: Discord Mobile voice message STT (strictly opt-in; ambient OPENAI_API_KEY / GEMINI_API_KEY are never read unless explicitly referenced with ${VAR})
# Option A — Google Gemini (recommended if you use Gemini):
# DISCORD_VOICE_STT_PROVIDER=gemini
# DISCORD_VOICE_STT_API_KEY=${GEMINI_API_KEY}
# DISCORD_VOICE_STT_MODEL=gemini-2.5-flash
# Option B — OpenAI / Whisper HTTP:
# DISCORD_VOICE_STT_PROVIDER=openai
# DISCORD_VOICE_STT_API_KEY=your-openai-api-key
# DISCORD_VOICE_STT_MODEL=whisper-1
# DISCORD_VOICE_STT_URL=https://api.openai.com/v1/audio/transcriptions
# Option C — Local CLI (execFile, never sh -c):
# DISCORD_VOICE_STT_PROVIDER=cli
# DISCORD_VOICE_STT_CMD=whisper-cli -m /path/to/model.bin -f {file}
```

`DISCORD_ALLOWED_USERS` is a comma-separated list of Discord user IDs.

**The bot fails closed.** If `DISCORD_BOT_TOKEN`, `DISCORD_GUILD_ID`, or `DISCORD_ALLOWED_USERS` is missing/empty (unless `DISCORD_ALLOW_ALL=true` is explicitly set), it refuses to start and logs the reason.

Both `~/.pi/discord.env` and `~/.pi/discord-state.json` are tightened to `0600` on startup — they hold a token and your user IDs.

| Variable | Default | Meaning |
|---|---|---|
| `DISCORD_BOT_TOKEN` | — | **Required.** Bot token from the Discord Developer Portal. Without it the integration stays off. |
| `DISCORD_GUILD_ID` | — | **Required.** Dedicated Discord server ID. The bot operates strictly inside this server and ignores DMs and other servers. |
| `DISCORD_ALLOWED_USERS` | empty | **Required** (unless `DISCORD_ALLOW_ALL=true`). Comma-separated Discord user IDs allowed to control sessions. |
| `DISCORD_ALLOW_ALL` | `false` | Open access without an allowlist. Only for a private server nobody else can reach. |
| `DISCORD_PROMPT_TTL_MS` | `600000` | How long a pending agent question waits before expiring (min 30s, max 24h). |
| `DISCORD_CATEGORY_ID` | unset | Optional single-category override for all active session channels. When unset, the bot creates one collapsible category per project (matching PiDash). |
| `DISCORD_ARCHIVE_CATEGORY_ID` | unset | Optional category ID for archived session channels (auto-creates/reuses `Pi Archive` when unset and cleanup is `archive`). |
| `DISCORD_ASK_CHANNEL_ID` | unset | Optional channel ID override for the dedicated `#ask-user` interactive prompts channel (auto-creates/reuses `#ask-user` when unset). |
| `DISCORD_PR_CHANNEL_ID` | unset | Optional channel ID override for the dedicated `#pr-ready` Status Page PR alert channel (auto-creates/reuses `#pr-ready` at position 1 below `#ask-user` when unset). |
| `DISCORD_PR_ALERTS` | `true` | Enables automatic `#pr-ready` alerts from the local Status Page hub. Set to `0` or `false` to disable. |
| `DISCORD_CHANNEL_CLEANUP` | `delete` | Disconnect lifecycle policy: `delete` (default when unset), `archive`, or `keep` (invalid values warn and fall back safely to `archive`). |
| `DISCORD_VOICE_STT_PROVIDER` | inferred from `DISCORD_VOICE_STT_*` | Explicit voice STT backend: `gemini` (alias `google`), `openai` (aliases `http`/`whisper`), or `cli`. Strictly opt-in via `DISCORD_VOICE_STT_*` variables — ambient `OPENAI_API_KEY`, `GEMINI_API_KEY`, and `GOOGLE_API_KEY` are never read automatically. |
| `DISCORD_VOICE_STT_API_KEY` | unset | API key for `gemini` (sent via `x-goog-api-key` header, never in the URL) or `openai`/`http` (Bearer token; optional for local loopback Whisper servers). Ambient provider env vars are never read automatically — to reuse an existing shell variable without duplicating the secret, explicitly reference it in `~/.pi/discord.env` via `${VAR}` (for example `DISCORD_VOICE_STT_API_KEY=${GEMINI_API_KEY}`; unset `${VAR}` references expand to empty string and fail closed). |
| `DISCORD_VOICE_STT_MODEL` | `gemini-2.5-flash` (`gemini`) / `whisper-1` (`openai`) | Model ID sent for voice transcription (Gemini model IDs are strictly validated against `/^[a-zA-Z0-9._-]+$/` before URL path construction). |
| `DISCORD_VOICE_STT_URL` | provider default | Optional custom endpoint override (`https://`, or `http://` on loopback only; embedded credentials, link-local/metadata hosts, and redirects are blocked). |
| `DISCORD_VOICE_STT_CMD` | unset | Local CLI command when using `cli` (for example `whisper-cli -m /path/to/model.bin -f {file}`), safely tokenized and run via `execFile` (never `sh -c`) with automatic temp-file cleanup. |
| `PIDASH_DISCORD_ENV_FILE` | `~/.pi/discord.env` | Where the credentials are read from. |
| `PIDASH_DISCORD_STATE_FILE` | `~/.pi/discord-state.json` | Where watches, threads, guild channel mappings, and remembered prompts are kept (`0600`). |

### 5. Restart the daemon

```text
/pidash restart
```

Credentials are read at startup only.

## Dedicated server channel-per-session mode

By default (when `DISCORD_CATEGORY_ID` is unset), Discord mirrors PiDash's full 3-level hierarchy — collapsible project categories, top-level sessions and COMS peers as text channels, and live read-only async/sync subagents as nested Public Threads:

```text
# ask-user                               ← dedicated mirrored interactive prompts & approvals (position 0)
# pr-ready                               ← dedicated Status Page merge-ready PR alerts (position 1)
▾ pi-config                              ← Level 1: collapsible project category
  # pi-config                            ← Level 2: main repo session (pinned first at position 0)
    ├─ test-runner · Run tests           ← Level 3: read-only Public Thread (live subagent)
    └─ background-job · Digest           ← Level 3: read-only Public Thread (live subagent)
  # issue-1810-discord-server-channels   ← Level 2: linked worktree session
  # pr-1807-cwd-boundary                 ← Level 2: supervised COMS peer (cname)
    └─ test-runner · unit tests          ← Level 3: read-only Public Thread (peer's subagent)
▾ example-repo
  # example-repo
```

- **Per-project categories & empty cleanup:** The project name comes from `projectRoot` basename → `projectSlug` / `comsProject` last segment → `cwd` (stripping `.worktrees/...` and ignoring Podman `/sandboxes/.../workspace`). When deleting or archiving removes the last channel from an auto-created project category (or after migrating channels out of the legacy `Pi Sessions` category), the empty category is removed automatically (explicit `DISCORD_CATEGORY_ID` overrides and `Pi Archive` when configured via `DISCORD_ARCHIVE_CATEGORY_ID` are never deleted). Set `DISCORD_CATEGORY_ID` if you prefer all active sessions inside one flat category instead.
- **Unambiguous PiDash/COMS channel names & 1:1 ordering:** Discord mirrors PiDash's exact sidebar ordering: `#ask-user` pinned at the top of the server (`position: 0`), active project categories sorted alphabetically (`a.name.localeCompare(b.name)`), and inside each category main non-peer sessions pinned first alphabetically (`position: 0`) followed by linked worktrees and COMS peers alphabetically (position updates are only sent when out of order). Channel names come strictly from PiDash / COMS identity — never git branch names (`#main`/`#stage`), never the first user prompt text, and never Podman sandbox `#workspace`:
  1. COMS peer (`supervisedPeer` or distinct `comsName`): `#<comsName>` (e.g. `#pr-1807-cwd-boundary`)
  2. Linked worktree under `.worktrees/<wt>`: `#<wt>` (e.g. `#issue-1810-discord-server-channels`)
  3. Main session: `#<comsName>` or `#<projectName>` (e.g. `#pi-config`, `#example-repo`).
  Sessions on another machine are in a category of their own, `<project> [remote]`, and their header card and `/status` say `🌐 remote (build-host)`. When a channel is not in such a category (a fixed `DISCORD_CATEGORY_ID`, or the category is full), its name ends with `-remote-<machine>` instead.
  Collisions inside the same category receive a short deterministic hash suffix.
- **Lazy per-turn Work Threads for tool calls, outputs & thinking:** In session channels, the main channel stays clean conversation only (user prompts, assistant replies, and interactive prompt cards). Intermediate tool calls (`🔧 ...`, deduplicated across `tool_call` and `tool_execution_start` so each invocation logs once), completed tool outputs (`✅` / `❌` + fenced output blocks from `tool_execution_end`, matching PiDash), and condensed model reasoning blocks (`💭 **Thinking**` accumulated from `thinking_delta`, buffered until the first tool call so 0-tool chat turns still create no Work Thread) are routed into a Public Thread lazily created on the **first** tool call of a turn (0-tool turns create no empty thread). Large tool outputs exceeding Discord's 2,000-character inline limit are uploaded directly inside the Work Thread as `.txt` or `.diff` file attachments (reusing `discord-outbound-files.ts`) with a concise fenced preview, and every tool output, thinking block, and tool preview passes through secret redaction (built-in credential patterns, raw and quoted auth/cookie headers, env/JSON/YAML secret fields, and active secret env values) before posting. The Work Thread attaches directly to the turn's prompt message when available, or opens from a compact `⚙️ Working...` starter message that waits for all in-flight tool-result, attachment, and thinking posts to settle before updating to `⚙️ Done (N tool calls)` and auto-archiving out of the left sidebar (remaining clickable right under the prompt message inside the channel; fail-soft if missing `Manage Threads`). Each new turn gets a fresh thread. If `Create Public Threads` is unavailable or Discord returns a transient error, the bot logs a warning and falls back only for compact inline tool status lines — verbose tool outputs and thinking blocks are **strictly Work-Thread-only** and are never dumped into the main session channel.
- **Live pinned Session Header Card & history backfill:** When a session channel is newly created or found empty (0 messages), the bot silently posts (`SuppressNotifications`) a clean status-only, color-coded **Session Header Card** Discord Embed (green idle, blue working, gray ended) showing `project`, `branch`, `model`, `context %`, `open tasks`, `cwd`, and Discord native `<t:UNIX:R>` `Started`/`Updated` timestamps, pins it (requires **`Pin Messages`** — Discord split this out of `Manage Messages`; fail-soft if missing, and automatically re-pins existing cards on the next `/pidash restart` once granted), persists its `headerMessageId`, and edits it **in place** (rate-limit debounced and only when fields change) as session state updates. Use `/stop`, `/tasks`, and `/diff` from anywhere in the channel for quick actions (pinned header cards stay status-only because Discord disables interactive buttons inside its Pinned Messages popover). The card is followed by the last 10 recent user/assistant conversation turns; existing non-empty channels are never re-backfilled on restart.
- **Status reactions & `🛑` reaction-to-abort:** When you send a prompt in a session channel, the bot reacts `⏳` on your message while Pi is working and swaps it to `✅` on clean completion or `❌` on error (fail-soft if missing `Add Reactions`). Reacting `🛑` (or `⏹`) on your active prompt message (or active turn) immediately aborts the running turn.
- **Color-coded Embeds & `<t:UNIX:R>` timestamps:** Interactive approvals and `ask_user` prompts render as **amber** embeds (settling to green/red/gray with `<t:UNIX:R>`), session errors render as **red** embeds, and header/status/tasks/diff cards use **green/blue/gray** embeds with Discord's native `<t:UNIX:R>` relative timestamps.
- **Nested read-only subagent threads (excluding Dream):** Live subagent children (`subagentChild`) attach as Discord Public Threads (`<agent> · <name>`) under their parent session channel, stream compact read-only progress (tool calls and final status), and auto-archive when finished. Background Dream workers (`Dream` / `disablePidash`) are skipped so memory dreaming never spams threads. Posting in a subagent thread replies that it is read-only and never forwards a prompt. If `Create Public Threads` is missing, the bot logs a warning once and falls back to posting a single compact start/finish status line in the parent channel.
- **Restart rediscovery & re-homing:** Each channel's topic stores `pi-session:<sessionId> | cwd:<cwd>` (plus persisted mappings in `discord-state.json`) so daemon restarts rediscover existing channels without duplicates, move reconnected channels back into their project category, pin main sessions first, and rename stale slugs (`#main`, `#stage`, prompt slugs) within Discord's 2-renames-per-10-minute rate limit.
- **Direct channel routing (no `/watch` required):** Messages, attachments, slash commands (`/status`, `/stop`, `/steer`, `/followup`, `/undo`, `/redo`, `/new-session`, `/model`, `/thinking`, `/compact`, `/tasks`, `/worktrees`, `/usage`, `/afk`, `/async`, `/cron`, `/coms`, `/memory`, `/mcp`, `/settings`, `/diff`, `/file`), reactions (`⏹`/`🛑`/`🔁`/`🗑`), streaming replies, tool announcements, and interactive `ask_user`/approval prompts route directly inside each session's channel. `#ask-user` and `#pr-ready` reject session-scoped commands cleanly. `DISCORD_ALLOWED_USERS` fail-closed authorization applies to every message and interaction, and messages or interactions outside `DISCORD_GUILD_ID` (including DMs) are ignored/rejected.
- **Private channels by default:** When `DISCORD_ALLOWED_USERS` is configured (and `DISCORD_ALLOW_ALL` is false), newly created and reused channels deny `@everyone` `ViewChannel` and allow the bot plus each allowed user ID. If the bot lacks `Manage Roles`, it logs a warning and creates channels without overwrites.
- **Reconnect grace window & cleanup modes:** A new session gets its channel after 5 seconds, so a Pi that some tool starts only to read its status gets none. On session disconnect, a 15-second grace timer avoids channel flicker during `/reload`. When the timer expires, `delete` (default) removes the channel (and sweeps leftover non-live `pi-session:` channels in `Pi Archive` on startup, removing an emptied default `Pi Archive` category), `archive` moves the channel to `Pi Archive` (pruning oldest non-live archived Pi channels before hitting Discord's 50-channels-per-category limit), and `keep` leaves it in place. Reconnecting an archived session moves its channel back to its project category. If you delete the channel of a running session, the bot stops sending to it and makes a new one the next time that session connects.
- **Dedicated `#ask-user` channel (focused notifications & cold-start parity):** On startup, the bot automatically creates or reuses a private top-level `#ask-user` text channel (or uses `DISCORD_ASK_CHANNEL_ID`), identified by topic marker `pi-ask-user` and never archived or deleted on disconnect or `/cleanup`. Interactive prompts (`ask_user` confirm/select/input, dangerous-command approvals, `outside_cwd_access` prompts) from any running top-level session wait `discord_ask_delay_minutes` (default `1` minute, range `0`–`60`, env `PI_DISCORD_ASK_DELAY_MINUTES`, resolved live per session `cwd` from `project > env > global > default`; `0` forwards immediately) before being mirrored to **both** the session's own channel and `#ask-user` (prefixed with `<@userId>` mentions for valid snowflake IDs in `DISCORD_ALLOWED_USERS` plus `[<project> / #<channel>]` and a clickable `<#channelId>` jump link) — including on a cold start before you have opened any channel or run `/watch`. Prompts answered in the TUI or PiDash within the delay window, or cancelled by session disconnect or shutdown, cancel the pending timer so zero Discord messages or `#ask-user` pings are sent; a replacement prompt for the same session both cancels any pending timer and immediately cancels any previously delivered Discord prompt for that session. Only the `#ask-user` copy sends `@mention` (`allowedMentions: { parse: [], users }` on send only; never on the session-channel copy and never on settlement edits) so Discord fires mobile push notifications without double-pinging or expanding untrusted `@everyone`/`@here` text. Answering via buttons/dropdown/modal in either channel, cancelling, expiring, or answering in the TUI resolves the prompt once: the session channel's copy is edited in place with disabled controls (`✅ Answered`, `❌ Cancelled`, `⏱ Expired`, `✅ Answered in TUI`) to preserve full Q&A history, while the `#ask-user` mirror message(s) are automatically deleted (after any Discord interaction acknowledgement finishes cleanly when answered inside `#ask-user`) so Discord clears the red unread `@mention` badge across desktop and mobile and `#ask-user` stays a clean live inbox of pending prompts only. If deleting a `#ask-user` mirror fails (for example missing permissions or a transient Discord error), the bot falls back to editing it in place with disabled controls and `allowedMentions: { parse: [], users: [] }`. Plain text typed in `#ask-user` never hijacks a session.
  - **Recommended Discord notification setup:** Mute your project categories (or the whole server) so streaming output stays quiet, and set `#ask-user` notifications to **All Messages** so your phone only pings when an agent needs your decision or approval.
- **Dedicated `#pr-ready` channel (Status Page merge-ready alerts):** When `DISCORD_PR_ALERTS` is enabled (default `true`; set `0` or `false` to disable), the bot creates or reuses a private top-level `#pr-ready` text channel (or uses `DISCORD_PR_CHANNEL_ID`) pinned at `position: 1` right below `#ask-user` with topic marker `pi-pr-ready`, protected from `/cleanup`, archive sweeps, and session deletion identically to `#ask-user`. If the bot lacks `Manage Roles`, it logs a warning and degrades gracefully (inheriting your dedicated private server's visibility, matching `#ask-user`). The bot polls the local Status Page hub (`GET /repos.json` plus each repo's `status.json`, failing soft when Status Page is stopped) and posts a green Embed with `<@userId>` mobile push mentions (`allowedMentions: { parse: [], users }`), project/repo identity (with a clickable Status Page link when non-loopback), PR `#number` + title, clickable GitHub PR link, author, branch/HEAD + main sync status, Qodo/CodeRabbit review + open threads, CI checks, E2E summary/notes, Stage/Deploy status, linked issues/Jira, and Discord `<t:UNIX:R>` relative timestamp whenever a PR transitions into `merge_ready === true`. Alerts are deduplicated by `repo#prNumber@headSha` in `discord-state.json` so daemon restarts never spam duplicates. When an alerted PR is merged or drops out of ready (new commits, conflict, failing checks, or closed), the bot edits the posted message in place silently (`allowedMentions: { parse: [], users: [] }`, never re-pinging) to mark it **Merged** or **Updated / no longer ready**.
- **On-demand cleanup & PiDash visibility:** Run `/cleanup` inside the configured server to delete archived Pi session channels immediately (`#ask-user` and `#pr-ready` are always protected). PiDash exposes sanitized read-only Discord status (`mode: "guild"` when enabled, `"disabled"` otherwise), registered guild slash `commands`, `#ask-user` metadata (`askChannelId`, `askChannelName`), `askDelayMinutes` (effective `discord_ask_delay_minutes`), `#pr-ready` metadata (`prChannelId`, `prChannelName`, `prAlertsEnabled`), voice STT status (`voiceSttConfigured`, `voiceSttBackend: "gemini" | "http" | "cli" | null`, and sanitized `voiceSttModel` on loopback for `gemini`/`http` — redacted to `null` for remote LAN callers and never leaking API keys, URLs, or CLI commands), channel mappings (`projectName`, `categoryId`, `channelId`, `channelName`, `headerMessageId`, `status`), and nested subagent threads (`mappedSubagents`) on loopback `GET /api/discord` (redacted for remote LAN callers) and in a collapsible **Discord** section (with Copy button) at the bottom of the PiDash sidebar.

## Sending prompts & mobile shortcuts

Inside any session channel (or an owned `/watch` thread inside your server):

- plain text is forwarded directly as a prompt to that session
- attachments are handled per type (see [Attachments from Discord](#attachments-from-discord))
- `/stop` also works as a plain message
- `/status` renders a card (session, state, model, branch, cwd, image capability) with reachable **link buttons** (LAN dashboard / diff viewer; loopback-only links are omitted)

**React to a message** instead of typing — one tap, no keyboard:

| Reaction | Target | Action |
|---|---|---|
| ⏳ → ✅ / ❌ | your prompt message (bot-managed) | live turn status (running → done / error) |
| ⏹ or 🛑 | your active prompt message or a bot message | stop that session's current turn |
| 🔁 | a bot message | resend the last prompt for that session (kept in state, capped at 4,000 chars) |
| 🗑 | a bot message | delete the bot message |

A reaction on a message outside the configured server or an unrelated channel does nothing, and an unrecognized emoji is ignored.

**Right-click or long-press any message → Apps → "Ask PI about this"** sends that message to the channel's session (or active fallback session when a server reply channel exists) as a prompt, without copy-pasting.

Files you send are copied into `<session cwd>/.pi/tmp/discord-inbox/`, and the prompt carries the path — so the agent can open, re-read, or move what you uploaded with its normal file tools.

A reply **notifies once**, when it starts: the first message is sent normally and every later delta arrives as a silent edit, so a long turn never buzzes per chunk.

Answers, `/cancel`, and `/dismiss` only address prompts belonging to that channel or thread (never an active-fallback session) and refuse when multiple sessions are asking there.

## Answering the agent

Questions arrive in both the session channel and `#ask-user` with **attached controls**: approve/deny buttons for a confirm, direct buttons for `<= 5` options or a dropdown for `> 5` options, and native Discord **Modal** popups bound to `promptId` for free-text / custom replies (`Reply with text…` or `Other…`). Answering via buttons, dropdown, or Modal in either `#ask-user` or the session channel resolves the prompt once, disabling controls on the session channel's copy and deleting the `#ask-user` mirror (with safe edit fallback on delete error). Typed replies in the session channel still work — `yes`/`no`, a number, the option text, or `/cancel` — while `#ask-user` requires using the attached buttons, dropdown, or Modal.

- **confirm prompts** (including dangerous-command approvals) get **Approve** / **Deny** buttons, and you can also reply `yes` / `no` in the session channel
- **select prompts (`<= 5` options)** get one row of direct option buttons; `ask_user` prompts also include an **Other…** button that opens a custom-reply Modal (bridged approvals never offer a free-text Modal)
- **select prompts (`> 5` options)** get a `StringSelectMenu` dropdown (up to Discord's 25-option cap); `ask_user` prompts also include an **Other…** button opening the same custom-reply Modal
- **input / free-text prompts** get a **Reply with text…** button that opens a multi-line Modal bound directly to `promptId`; typing the reply in the session channel also works

Any prompt can be dismissed with `/cancel`. Multi-line approval prompts (including dangerous-command prompts with fenced shell command blocks) are delivered in full — bolding only the session header line so fenced code blocks and explanations render cleanly — and split across Discord's 2,000-character message limit while keeping code fences balanced. A prompt that is not answered **expires after 10 minutes** instead of silently consuming your next message, and pending prompts are never written to disk — a restart cannot leave one waiting.

## What you see while it works

- assistant output is posted as one message **edited as it streams** (throttled), rather than only arriving when the turn ends
- normal replies (`<= 3,600` chars) stay inline; long replies (`> 3,600` chars) or large unified diffs (`> 2,000` chars) are uploaded as a single concise preview message alongside a bounded file attachment (`changes.diff`, `response.md`, or `output.txt`, capped at 8MB) instead of flooding chat with 5+ split chunks (falls back to inline chunks automatically if file upload fails)
- tool calls are routed into lazy per-turn Work Threads (`🔧 bash — cargo test`) so the main session channel stays clean conversation
- messages sent from the TUI are echoed once; prompts you sent from Discord are not echoed back to you

## Commands

| Command | What it does |
|---|---|
| `/sessions` | Paginated, ephemeral list of active sessions with buttons to watch one |
| `/watch session:<name>` | Watch a session in a thread (with autocomplete; falls back to the session's dedicated channel if thread creation fails) |
| `/status` | The session's model, branch, state, cwd, and reachable dashboard/diff links |
| `/stop` | Interrupt the running turn |
| `/steer message:<text>` | Inject a mid-turn course-correction (`delivery: "steer"`) into the watched session, echoing confirmation in the channel (sends immediately if idle) |
| `/followup message:<text>` | Queue a follow-up message (`delivery: "followUp"`) to run after the current turn finishes, echoing confirmation in the channel (starts immediately if idle) |
| `/undo` | Revert working-tree file changes from the last mutating turn via the session's per-turn snapshot handler (`turn_snapshots`) and report the summary or unavailability reason |
| `/redo` | Re-apply working-tree file changes from the last undone turn snapshot and report the summary or unavailability reason |
| `/new-session [cwd] [model] [prompt]` | Start a fresh Pi session via the same `new-session` path as PiDash (`NewSessionDialog`), with `cwd` autocomplete over known project paths/active sessions, optional `model` autocomplete, optional initial `prompt`, safe path validation, and auto-linked Discord channel reporting |
| `/compact` | Compact the session's context |
| `/cleanup` | Delete archived Pi session channels in the configured Discord server |
| `/disconnect` | Stop watching — clears the watch, its threads, and pending questions |
| `/model [value]` | Switch model with live `provider/model-id` autocomplete (filtered, capped at 25), or omit `value` to open the paginated model picker |
| `/thinking [value]` | Show current thinking level or pick from fixed choices (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`) |
| `/async` | Background async agents, with Stop buttons |
| `/cron` | Scheduled cron jobs, with Stop buttons |
| `/tasks [action]` | List open tasks (default) with interactive Complete buttons + Modal for `[you]` user-assigned tasks (optional completion note, `completedBy: "user"`), or run `complete` (`id`, optional `note`), `create` (`subject`, optional `description`, `assignee`), and `delete` (`id`, pending tasks only) |
| `/worktrees [action]` | List git worktrees (default — branch, dirty count, PR, active COMS peers), `prune` stale metadata + `.worktrees/` ghosts, or guarded `remove` (with `target` autocomplete and explicit confirmation / `--force` button via `browser-ops.ts`) |
| `/usage [period] [scope]` | Discord Embed summarizing token and `$` cost breakdowns (`period`: `today`, `7d`, `30d`, `all`; `scope`: `session`, `project`, `all`) backed by the same SQLite usage data source as PiDash `UsagePanel` / `/api/usage` |
| `/afk [action]` | Toggle global AFK mode (`on`, `off`, or `status`, default `status`) synced with `~/.pi/afk.json` and the bound session |
| `/coms [action] [peer] [message] [project]` | Manage COMS peers: `list` (default, live + revivable stopped peers), `queue` (inbound + outbound pending), `send` (message a peer), `kill` (stop a peer), or `revive` (respawn a stopped supervised peer) |
| `/memory [action] [query] [text] [category] [dream_action]` | Manage project memory: `status` (default), `search`, `add` (with secret/guardrail validation), `forget` (by query or entry ID), or `dream` (`status` or `run`) |
| `/mcp [action] [server]` | Manage MCP servers: `list` (default, with one-tap Reconnect buttons), live-session `reconnect` (single server or `all`), `login`, or `logout` |
| `/settings [key] [category]` | **Read-only** view of effective `pi-config` settings (with where each value comes from: project, global, environment or default, filtered by key or category with autocomplete, masking secret values and redacting inline credentials; never mutates settings from Discord; guarded in `#ask-user` and `#pr-ready`) |
| `/diff` | Link to the session's diff viewer |
| `/file path:<rel>` | Send a file from the session's working directory (ephemeral reply, 8MB max) |

`/file` is confined to the session cwd — `..` and absolute paths are refused. Files up to 8MB are sent as attachments in a private ephemeral interaction reply.

## Attachments from Discord

| Kind | Behaviour |
|---|---|
| Images ≤ 8MB | forwarded to the agent as images — **only if the session's model accepts image input**; otherwise you are told they were not sent. A copy is written to `<session cwd>/.pi/tmp/discord-inbox/` and the prompt names the path |
| Voice / audio (`audio/*` or `.ogg`, `.mp3`, `.wav`, `.m4a`, `.webm`) ≤ 10MB | transcribed via the explicitly configured `DISCORD_VOICE_STT_*` backend (Google Gemini `generateContent`, OpenAI-compatible Whisper HTTP endpoint, or local `execFile` CLI via `DISCORD_VOICE_STT_CMD`; ambient `OPENAI_API_KEY`/`GEMINI_API_KEY` are never read), echoed back in the session channel as `🎙️ *"<transcript>"*`, and forwarded directly to Pi. When no `DISCORD_VOICE_STT_*` backend is configured, the bot replies with an actionable setup hint instead of dropping the voice note |
| Text-like files ≤ 100KB | inlined into the prompt, and also saved to the inbox so the agent can read or move it |
| Larger or binary files | named in the prompt, with the reason they were not included |

## PiDash Browser Voice-Note Input

The same opt-in `DISCORD_VOICE_STT_*` configuration in `~/.pi/discord.env` (even when the Discord bot itself is disabled) also enables the microphone button in PiDash's `InputBar`:

- **Capability gating:** Connected browser sessions receive `voice_capabilities` (with an ephemeral 32-byte per-WebSocket session token bound to the client's IP) over `/ws/browser`, while `GET /api/discord` continues to report sanitized `voiceSttConfigured` status. When STT is unconfigured or the browser lacks `navigator.mediaDevices.getUserMedia` / `MediaRecorder` (browsers require `localhost` or `https://` for microphone capture), the mic button stays hidden.
- **Recording workflow:** Tap the microphone button to start recording (`audio/webm`, `audio/ogg`, or `audio/mp4`, capped at 5 minutes / 10 MB) with a live timer, Cancel, and Stop & Transcribe controls. Stopping uploads the clip to `POST /api/voice/transcribe` (following PiDash's configured `pidash_bind` with `Host`, `Origin`, `Sec-Fetch-Site`, IP-bound `X-Pidash-Voice-Token`, bounded upload timeout, and container duration inspection) and inserts the transcript into the active session's prompt box focused for review or immediate send.
- **Sanitized errors:** Upstream STT errors, API keys, provider response bodies, and local filesystem paths are never returned to browsers.

## Troubleshooting

- **Bot never comes online:** `DISCORD_BOT_TOKEN` is missing, `DISCORD_GUILD_ID` is missing, or `DISCORD_ALLOWED_USERS` is empty without `DISCORD_ALLOW_ALL=true` — the log states which. Run `/pidash restart` after editing `~/.pi/discord.env`.
- **"Not authorized." reply:** your user ID is not in `DISCORD_ALLOWED_USERS`. You get one reply per window, then silence.
- **"This bot only operates inside the configured Pi Discord server."** You ran a command in a DM or in a server whose ID does not match `DISCORD_GUILD_ID`.
- **Slash commands missing in your server:** commands are registered strictly on `DISCORD_GUILD_ID` at startup; verify the bot was invited with the `applications.commands` scope and `DISCORD_GUILD_ID` matches your server ID.
- **A prompt stalls:** it expires after 10 minutes; answer with the buttons or `/cancel` and retry.
- **No streaming edits:** very short turns are posted once at the end rather than edited mid-flight.
- **"The application did not respond":** the daemon (and the bot inside it) is not running — start it with `/pidash start`. Check `~/.pi/logs/pidash-discord/<session>/main.log` for `bot connected`.
- **"This command is outdated":** your Discord client cached an older command definition. Restart the Discord app to refresh cached guild commands.
- **Reaction shortcuts do nothing:** the bot lacked the `Add Reactions` permission in that channel, or the message is not one of the bot's own.

## Related Pages

- [Chat Clients (Signal, Telegram, …)](chat-clients.html) — the shared adapter contract this bot implements
- [Using the Web Dashboard](using-the-web-dashboard.html)
- [Daemon & Websocket Networking](daemon-and-websockets.html)
- [Running Background Agents and Scheduled Tasks](async-agents-and-cron.html)
- [Inter-Agent Communication Network](inter-agent-communication.html)
