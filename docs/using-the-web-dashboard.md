# Using the Web Dashboard

Monitor multiple active terminal sessions, interact with background tasks, and perform visual code reviews without leaving your workflow. Using the local React UI allows you to manage long-running agents and inspect git diffs across multiple projects from a single browser window.

- **Prerequisites:**
  - An active Terminal UI (TUI) session (the web features cannot be launched from CLI-only modes).
  - Port `19190` available on your machine (the default port for the global dashboard).

## Quick Example

Start the global dashboard directly from your active TUI session:

```text
/pidash start
```

Once the background server launches, the TUI status line shows a clickable `pi-dash` link to `http://localhost:<pidash_port>`. Click the label or open that URL in your web browser to manage your workspace.

## Step-by-Step Guide

1. **Launch the Dashboard:** Run the `/pidash start` command inside your active session. The background server will initialize and establish a WebSocket connection with your terminal.
2. **Navigate Sessions:** Open the dashboard URL in your browser (or deep-link directly to a specific session or COMS peer via `/?session=<sessionId>` or `/?peer=<comsName>&project=<comsProject>` — URL targets take strict priority over `localStorage`, retry automatically as WebSocket sessions arrive, cancel immediately if you manually select another session, and auto-expand any collapsed sidebar group). A refresh returns to the place you were last: the overview or the open session, with its panel (on a phone, without the panel). After a link was used, this counts once you go somewhere else. The browser tab title syncs to `<session title or project> — pidash` (prefixed with `[!]` whenever the watched session is waiting for input, reverting to `pidash` when no session is selected). The sidebar lists **Pinned** sessions first, then **Needs you**, **Working** and **Idle**; empty groups are hidden, and a session stands where the most urgent of its peers and subagents belongs. Switch **Group by** to **Project** to get one group per project folder instead. Grouped by project, the sidebar follows one strict hierarchy — **Project → Session → nested async agents & nested peers → peer's nested async agents** — with no separate bottom Coms or unattached section: direct interactive remote main Pi sessions (connected via `remote_hub_mode` / `pi_ws_remote_url`) appear at top level under their repo folder with a `remote · <machine>` badge and `🖥️` remote-host icon, distinct from containerized remote supervised peers which nest beneath their spawning parent session or under `Peers (N)` with `📦`/`🐳` badges. Supervised COMS peers (both native `.worktrees/*` peers and rootless Podman `workspace` peers) nest directly beneath their spawning parent session (falling back to their owning project group by `projectRoot`, `comsProject`, or `cwd` basename when the parent is closed or absent) and display their `comsName` instead of the generic model name. Sessions waiting on user input have an accent highlight and a `waiting for input` label (plus compact attention and busy count badges on collapsed project, parent, and **Archived** headers so waiting chats remain noticeable without duplicating rows); selecting a session inside a collapsed container auto-expands it. Hover any session row (on a touch screen, open the session) to **Reload**, **Rename**, **Pin/Unpin** or **Archive/Unarchive** it (persisted in `localStorage`, with a collapsible **Archived** section at the bottom that is closed by default and auto-unarchives a session when you send it a message or command). Clicking a session name switches the dashboard to that session's live stream; **Find a session** searches all of them by title, folder, model or branch; the folder button in the header loads the current project's saved session files and can switch the terminal itself onto one.
   **Overview** at the top of the sidebar shows how many sessions need you. It lists all sessions by state, lets you answer their open questions without opening the chat (choose an option, or type your own answer when the agent used `ask_user`), and shows the decision model, skills, Discord and `pi-ws-server` status. The `+` at the top of the sidebar starts a new session: choose the open Pi it runs in (a project with several sessions has one entry for each), and optionally a name and a model. The `+` of a session row opens the same dialog with that Pi chosen. The new session takes the place of the one that Pi shows; the old one stays saved. The icons at the bottom of the sidebar open the same decision model, skills and Discord details, notifications, the theme and the keyboard shortcuts.
3. **Adjust Agent Settings:** The message box has two dropdowns. The model dropdown lists every model your `modelRegistry` reports as available (each row shows its provider) and switches the session to the one you pick. The thinking-level dropdown appears only for reasoning-capable models and sets the level directly. Both changes are applied to the running terminal session immediately. The header shows meters for the context window and the plan limits, and has buttons to compact the context, search the messages (with a type filter) and switch the saved session. The line under the message box shows the git branch, the number of linked worktrees, the Coms name, crons, agents, token counts, cost, the container and machine, and a `diff` link to the project's diff viewer (deep-linking directly to the active session's worktree and branch via `?session=...&worktree=...&branch=...`, including for supervised COMS RPC peers).
4. **Monitor Background Tasks, Worktrees, & Settings:** The `N agents` and `N crons` popovers under the message box list running async agents and scheduled cron jobs with per-item **Kill** buttons, plus **Kill All** when more than one is present. The tabs under the session title open **Tasks**, **Worktrees**, **Coms**, **Memory**, **MCP**, **Q&A**, **Usage** and **Settings** beside the chat, with full TUI parity:
   - **Tasks:** Displays `[you]` and `[llm]` assignee badges, `All` / `Mine [you]` (with open count badge) / `Agent [llm]` / `Open` filters, collapsible task details (full description, clickable `blockedBy` links that open the blocking task, `completedBy`, and `completionNote`), a `+ New` assignee toggle (`Agent [llm]` / `Me [you]`), direct **Done** completion with optional `completionNote` for `[you]` tasks (notifying the agent identically to TUI `/tasks`), and one-click **Copy** buttons.
   - **Worktrees:** Inspect all git worktrees (or open the panel by clicking the worktree count under the message box) with branch/tag badges (`main`, `current`, `bare`, `locked`, `prunable`), dirty counts, active COMS peers, and clickable GitHub PR links; expand any row for `git status --short` and one-click **Copy Path**; refresh or prune stale worktree metadata (`git worktree prune -v`) and unregistered `.pi/`/`graft`-only ghost directories under `.worktrees/`; and run single or multi-select guarded removal with an explicit confirmation modal (protected main, current, locked, and active-COMS-peer worktrees remain strictly hard-blocked both in the UI and server-side, while dirty or unknown-dirty worktrees prompt with a **Cancel** / **Force remove** dialog showing the exact reason before running `git worktree remove --force`, and `.pi/`/`graft`-only leftovers remaining after git unregisters a removed worktree are cleaned up automatically).
   - **Coms:** Toggle between `This project` and `All projects` peer scope, inspect peer status/context/purpose and runtime badges (`🐳` for Podman sandbox containers vs `💻` for native host peers, mirrored on supervised peers in the session sidebar), jump to local peer sessions via `⇢ watch`, stop supervised peers with inline **Kill** confirmation, inspect and cancel local **Inbound Queue** items, and copy peer or queue details. Supervised COMS peers display their `comsName` whenever no custom session title is set across nested rows, project peer groups, **Pinned**, and **Archived** sections so concurrent peers stay distinguishable (and can be opened directly as interactive sessions).
   - **Memory & MCP:** Both panels include manual **Refresh** buttons (plus a manual **Dream** trigger in **Memory**) and one-click **Copy** buttons across topics, Situation Report, errors, raw output, and login/logout command output — collapsible for readability and never truncated when expanded.
   - **Settings:** A scrollable left category sidebar lists every settings group with key counts, the search bar filters across all categories simultaneously, **Project** / **Global** scopes stay strictly isolated (Global never shows Project overrides), `global-only` settings appear dimmed with a `global-only` badge on the **Project** tab and reveal an inline warning pointing to **Global** scope when interacted with, and each row includes a one-click **Copy** button for its value.
5. **Send Prompts:** You can type prompts directly into the web UI, including images. The dashboard forwards them to the watched session as follow-up instructions for the agent. The input bar's command palette lists the pi-config commands PiDash can run, plus your prompt templates and skills (`/skill:name`), which Pi expands as in the terminal. A message that starts with a file path is sent as normal text. In the transcript, the thinking and tool calls between two messages are grouped as steps: each opens on its own, and a long turn shows its last steps until you ask for the earlier ones. Code blocks, tables, bold text and headings are set apart. The lines at the left edge of the chat stand for your prompts: hover one to see the prompt and the start of the answer, and click it to jump there (`↑` / `↓` move between them; not shown on a phone). `ask_user` prompts render inline with `1`–`9` keyboard selection (ignored while a text field is focused) and multi-line custom answer support (`Enter` to submit, `Shift+Enter` for a new line), `async-agent-result` (including cron completions) and `coms-*` (`coms-inbound`, `coms-response`, `coms-peer-joined`, `coms-peer-left`) custom messages render as 1-line collapsible cards matching the TUI and expand to their full untruncated output on click or search match, every transcript section (messages, compact custom cards, thinking/system blocks, collapsed tool rows, and expanded tool call/result boxes showing full tool arguments and multi-part outputs) provides a one-click **Copy** button, and queued prompts wait for the current turn to finish. **Stop** (or the `abort` keybinding) interrupts the running turn.
6. **Rename a Session:** Hover a session in the sidebar and click the pencil icon to rename it in place (`Enter` to save, `Esc` to cancel).
7. **Stop the Dashboard:** When you are finished, shut down the web server by running `/pidash stop` in your terminal. It stays off, also for other and new sessions, until `/pidash start`.

## Advanced Usage

### URL Deep-Linking

Open a specific session or supervised COMS peer directly via URL query parameters:

- `http://127.0.0.1:19190/?session=<sessionId>` — selects the exact matching `sessionId` (highest priority).
- `http://127.0.0.1:19190/?worktree=<folder>` — selects a session in this folder, else one below it, preferring an active session. PiDiff and the Status Page link this way.
- `http://127.0.0.1:19190/?peer=<comsName>` — selects the peer with matching `comsName`, preferring an active session over inactive ones.
- `http://127.0.0.1:19190/?peer=<comsName>&project=<comsProject>` — disambiguates peers sharing a name across projects by requiring an exact `comsProject` match (preferring active over inactive).

Deep-link targets override `localStorage` on initial load, retry automatically as late-arriving WebSocket sessions (`session_added` / `session_updated`) appear (including promoting a provisional inactive `?peer=` match when an active match arrives during the settling window), auto-expand collapsed sidebar project groups/parents/Archived sections, cancel immediately if you manually select another session, and fall back gracefully to normal `localStorage` session restore when no target matches.

### Dashboard vs. Diff Viewer vs. Status Page

The project uses three distinct web interfaces depending on what you need to accomplish:

| Feature | `/pidash` (Web Dashboard) | `/pidiff` (Diff Viewer) | `/statuspage` (PR Status Page) |
|---------|---------------------------|-------------------------|--------------------------------|
| **Scope** | Global (sees all active sessions) | Global (diffs of all active sessions) | Multi-repo Hub (or single-repo) |
| **Port Mapping** | Fixed (`19190` by default) | Fixed (`19290` by default) | Fixed (`47145` by default) |
| **Primary Use** | Session switching, model/thinking config, background task monitoring | Visualizing git diffs, publishing inline code review comments | Live PR readiness (`Ready for you` / `Not ready`), CI, worktrees, peers, issues |
| **Commands** | `/pidash start`, `/pidash stop`, `/pidash restart`, `/pidash status` | `/pidiff start`, `/pidiff stop`, `/pidiff restart`, `/pidiff status` | `/statuspage`, `/statuspage start`, `/statuspage stop`, `/statuspage restart`, `/statuspage status` |

### Moving Between the Three Pages

PiDash, PiDiff and the Status Page work the same way:

- **Links:** `PiDash`, `PiDiff` and `Status` at the top of every sidebar open the other page in the same tab and keep the session or project you look at. A page that does not run is grayed out. The links use `?session=<sessionId>&worktree=<folder>`, which all three understand.
- **Theme and sidebar width:** a choice in one page applies to all three, in this browser. Drag the edge of the sidebar, or focus it and use the arrow keys. A double click brings the default width back. The theme is dark until you switch it.
- **Back:** the Back button of the browser returns to the previous session or project.
- **Keys:** `Ctrl+K` finds a session or project, `Ctrl+↑` and `Ctrl+↓` go to the previous and next one, `Ctrl+1` to `Ctrl+9` jump to the first nine. The keyboard button in the sidebar lists them. Change them in PiDash, for all three pages. In PiDiff and on the Status Page they do nothing while you write in a text field.
- **Icons:** the same icon with another line below it. PiDash has a blue line, PiDiff a red and a green one, the Status Page three dots, and a green dot at the top when a pull request is ready.

The theme, the width and the keys are saved in cookies (`pi-theme`, `pi-sidebar-width`, `pi-keys`), because the pages run on three ports of one address and only cookies are shared between ports.

### Using the Diff Viewer

`pidiff` is the page for reviewing code changes. One server shows the sessions of all projects; it starts with the first interactive Pi and stays until you stop it. If it was stopped, start it from any session:

```text
/pidiff start
```

1. The status line shows a clickable `pi-diff` label in Git repositories. It opens the page directly on your session, as do the `diff` links in PiDash and Discord. From the PiDash overview, `PiDiff` at the top of the sidebar opens the list of all sessions with none chosen (`?view=sessions`). Podman peers have a `🐳` badge.
2. The sidebar has the list of sessions (also of other projects), the changed files with search, and your pending comments. At the bottom is the switch between light and dark. On a phone, the menu button opens the sidebar.
3. Read the diffs side by side or unified. Click a line number to write a comment. **Edit** changes it in place. **Resolve** and **Delete** take it off the list, so it is not published. Each branch, worktree, and Podman peer is a tab at the top, and **Commits** compares two commits. The **View** menu has the code theme, the font size, and the other display options. **Copy** on a file copies its changes as a patch. When the changes cannot be loaded, the page says why, and **Refresh** tries again.
4. Once you publish review comments from the web UI, they are automatically injected into your TUI session as formatted instructions. The active agent will read the comments and begin resolving them.

To check whether it runs, and where:

```text
/pidiff status
```

> **Note:** `/pidiff stop` stops the viewer for all sessions of the machine. It stays off until `/pidiff start`. With a remote hub, pidiff runs on the machine of the hub, and `/pidiff` shows only its status and link.

### Built-in Status Page (`/statuspage`)

The `statuspage` extension runs a loopback-only SSE HTTP hub (`http://127.0.0.1:<statuspage_port>`, default `47145`) that renders a live `Ready for you` / `Not ready` board for open pull requests, worktrees, COMS peers, running async agents, open issues, and recently merged PRs.

- **Navigation links:** When running, the TUI footer displays a clickable `status` link (`9b-statuspage` slot, ordered right after `pi-diff` and `pi-dash` on Line 2 of the 2-line extension status footer) and PiDash displays a `status` link under the message box next to `diff` deep-linking directly to `/?repo=<slug>`.
- **Remote hub TUI links:** In `remote_hub_mode`, the `pi-dash` link uses the configured remote hub host with the PiDash port (never `localhost` or the hub's `/ws/peer` port), the `pi-diff` link opens this session in the hub's pidiff, and the `status` slot discovers the hub's Status Page port from `pi-ws-server` `GET /api/health` (`statuspagePort`) before probing `GET http://<hub-host>:<statuspage_port>/api/health` on the normal bounded liveness poll. When healthy, it links to `http://<hub-host>:<statuspage_port>/?repo=<slug>` if the hub lists the repo of this session (or the hub root otherwise) and clears automatically when the hub's Status Page becomes unreachable; local daemon spawning stays disabled. Every computer that can open the hub's Status Page can also use Refresh and remove a repo there.
- **2-layer readiness model (strict AND):** `Ready for you` requires both Layer 1 GitHub merge readiness (mergeable, non-blocking `mergeStateStatus` — including `UNSTABLE`, which still blocks even if only an `ignored_checks` check failed — all checks including `can-be-merged`/`verified` green, GitHub review decision satisfied, 0 unresolved threads) and any active Layer 2 extended gates (`statuspage_ai_reviewer` at HEAD, `statuspage_e2e_gate` at HEAD), while hiding inactive optional gate pills. In `auto` mode, AI reviewers are detected strictly from live PR check runs and PR review/comment evidence (never from repo config files on disk). Repositories using stricter workflows can configure `statuspage_ai_reviewer` (`auto` | `qodo` | `coderabbit` | `both` | `off`), `statuspage_e2e_gate` (`auto` | `required` | `advisory` | `off`), `statuspage_stage_branch` (`auto` | `off` | `<branch>`), and `statuspage_required_checks` in `pi-config-settings.json`.
- **Stage & deploy chips:** When a `stage` integration branch is active (`statuspage_stage_branch`), each PR card displays two extra pills showing whether that PR's latest HEAD is in the stage branch (`in <branch>`, `in <branch>: behind`, or `not in <branch>`) and deployed locally (`deployed`, `deployed: behind`, or `not deployed`, verified via git ancestry against `<out>/deployed.json` written atomically by `development/deploy-all.sh`), and the Stage summary card shows whether stage HEAD itself is deployed. When no stage branch is active, those chips are omitted.
- **Remote interactive session badges:** In the Repositories sidebar (both multi-repo Hub and single-repo views), repos with active direct remote interactive Pi sessions display a compact `⇄ <machine>` badge (or `⇄ <machine> +N` when multiple machines are connected) with a hover tooltip listing the active remote sessions and host machines.
- **Repos on other machines:** The Hub also lists the repo of every Pi session that is connected from another machine, with the machine name. Everything about it comes from `pi-ws-server`; the Status Page reads no files of that repo.
  - A session belongs to a local repo only when both have the same `origin` remote. The same folder name on two machines gives two entries.
  - PR data comes from GitHub. A repo without a GitHub remote says that PR data is not available, and still shows Git state, agents, and peers.
  - When the session disconnects, the page says so and keeps the last Git state for 24 hours. You can then remove the entry with `×`.
  - A repo in a network folder (NFS, SMB, sshfs, …) is never read. Such an entry is removed from the list; open a Pi session on the machine that has the repo instead.
- **Failed loads:** A repo that cannot be loaded shows its own name and the reason, never the data of another repo. An unknown `/?repo=<slug>` says so.
- **Usage analytics:** The always-visible `Usage` tab (`?view=usage`) reads `GET /api/usage` from the Status Page server, which queries `~/.pi/statuspage/usage.db` read-only. `pi-ws-server` is the sole writer: every connected Pi session streams idempotent turn-level `usage.record` events plus a bounded `usage.sync_batch` on connect/session switch, deduplicated by `(sessionId, entryId)`. Local native, local Podman, remote native, and remote Podman sessions are all covered, and the hub stamps `machine` / `remote` from authenticated connection metadata so remote sessions cannot spoof attribution. Session rows and the session detail view show `remote · <machine>` / `local · <machine>` badges. Projects that ran on another machine have the badge of the sidebar (`⇄ <machine>`, in PiDash's Usage panel `remote · <machine>`), and a sandboxed peer is listed as `peer: <name> · <project>` with the machine that started it. Host paths are redacted for non-loopback callers.
- **Cache misses:** The usage totals show how many turns missed the prompt cache and the five most expensive causes, for the selected project or session. A miss re-sends the conversation at the uncached price ([causes](daemon-and-websockets.html)).
- **Commands & tool parity:** Use `/statuspage [start|stop|restart|status]` or `daemon_manage(name="statuspage", action=...)`.

### Local Read-Only JSON API

External tools, status bars, and scripts running on the same host can query `pidash`'s loopback-only read-only HTTP JSON endpoints (`GET /api/status` — including `sessions.remoteMain` for active direct remote interactive Pi sessions — `/api/peers`, `/api/worktrees`, `/api/tasks`, `/api/agents`, `/api/crons`, `/api/settings`, `/api/memory`, `/api/review`, `/api/trail`, `/api/skills`, `/api/daemons`, `/api/security`, `/api/version`) on `http://127.0.0.1:<pidash_port>`. Non-loopback callers receive `403`, non-`GET` methods receive `405`, and secrets/private tool outputs are never exposed. See [Daemon & Websocket Networking](daemon-and-websockets.html) for the full endpoint table and query parameters.

### Running in Containers

The pidash extension detects whether a session is running inside a container (it checks for `/.dockerenv` and `/run/.containerenv`) and shows a 📦 marker on that session in the dashboard. Ensure you expose the necessary ports when launching your container so your host machine's browser can connect:
- Map port `19190` for the global dashboard. Note that the daemon itself listens on `0.0.0.0`, so the mapping is what makes it reachable from the host.
- If using the diff viewer, map a specific port range and ensure your environment is configured to allow dynamic port allocation.

> **Note:** `/pidash stop` and `/pidiff stop` turn a server off until you start it again. Headless runs start no server.

## Troubleshooting

- **Dashboard fails to start:** Check if another application is using port `19190`. You can change the port by setting the `PI_PIDASH_PORT` environment variable (or `pidash_port` in `pi-config-settings.json`) before starting your session.
- **Session not showing in UI:** Ensure your terminal is running in TUI mode. The web interface relies on the TUI's event hooks to synchronize state.
- **Cannot connect to diff viewer:** Run `/pidiff status`. When it does not start, port `19290` may be in use; choose another one with `pidiff_port`. The log is `~/.pi/pidiff-server.log`. With a remote hub, pidiff has to run on that machine, and `pi_ws_bind` there has to allow other machines.
- **Session controls greyed out:** a session that is not active is shown dimmed, and the info-bar controls are disabled. Start or activate the session in Pi first.

See [Installation & Quickstart](quickstart.html) to learn more about basic chat commands, or read [Managing Custom Agents](managing-custom-agents.html) to understand how background async tasks operate.

## Related Pages

- [Daemon & Websocket Networking](daemon-and-websockets.html)
- [Installation & Quickstart](quickstart.html)
- [Running Background Agents and Scheduled Tasks](async-agents-and-cron.html)
- [Discord Bot Notifications](discord-bot.html)
- [Automating Code Reviews](automating-code-reviews.html)
