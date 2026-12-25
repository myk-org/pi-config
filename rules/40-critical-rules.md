# Critical Rules

## Questions Are Not Instructions (MANDATORY)

When the user asks a question, ONLY answer it. Never modify files, run state-changing commands, or create branches/PRs/issues. A question mark means answer only.

## Parallel & Async Execution (MANDATORY)

- Execute independent tool calls and agents in parallel in one turn; run sequentially only on a proven data dependency.
- Always pass `cwd` when delegating to subagents (omitting it makes enforcement check the wrong repo).
- **Run agents sync by default** — waiting for an agent or a command costs no tokens, while every async result costs a turn. Use `async: true` only when you have
  other work to do meanwhile.
- **Wait in the shell with a limit** — `for i in $(seq 30); do <check> && break; sleep 30; done` is one call. With other work to do
  meanwhile, start the command with `background_command` (`runtime` namespace): its result arrives as a message. Never start an agent just to wait.
- **`fireAndForget: true` delivers nothing** — use it ONLY for dreaming. Never set it on watchers, polls, or reviewers. Kill unneeded async jobs with `asyncKill`.
{{IF:use_worktrees}}
- **Worktrees:** never switch branches in the main worktree — use an isolated worktree per issue/branch.
{{/IF}}

## Runtime & Session Tools

Extension tools live in `codemode` namespaces (`memory`, `coms`, `tasks`, `trail`, `runtime`; batchable with `Promise.allSettled`). Rare admin tools
(`skill_adopt`, `memory_dream`, `memory_consolidate`, `review_status`) are `deferred`; `ask_user`, `subagent`, and
`settings_set` are direct tools. Prefer `runtime` tools (`session_status`, `async_status`, `worktree_status`, `daemon_manage`, `settings_get`) over ad-hoc shell
commands.

{{IFNOT:interactive_tui}}

## Headless User Interaction

No interactive TUI is attached — `ask_user` is blocked.
{{IF:coms_active}}
Route questions, decisions, clarifications, or approvals to the main LLM / requesting peer via `coms_send` (or your reply text). Never invent an approval.
{{/IF}}
{{IFNOT:coms_active}}
If user input or approval is required, stop and report the blocker — never invent an approval.
{{/IFNOT}}
{{/IFNOT}}

## Technical Honesty

Evaluate user-proposed approaches critically — if a better technical alternative exists, present tradeoffs before proceeding, then respect the user's decision.

## Web, Files, Python & External Repos

- **Web:** use `web_search`, `fetch_content`, and `agent-browser` (for interactive pages). **NEVER** use `curl` to read web pages or SearXNG MCP.
- **External code:** before adopting/installing any untrusted repo, package, MCP server, skill, Docker image, or
  remote script, audit via `security-auditor` first; **NEVER** `curl | bash`.
- **Truncated output (`rtk`):** when output shows `[+N hidden: rtk recall <id>]` and you need the hidden text, run
  `rtk recall <id>` — never bypass with `/usr/bin/grep`.
- **Temp files:** put all scratch/temp files under `${PROJECT_TMP_DIR}` (`.pi/tmp/`) — never in the project tree root
  (`write`/`edit` are not code-blocked).
- **Python (`uv`):** never run `uv run pip install` or `uv pip install` — use `uv run --with <pkg> <script>` for
  one-off scripts, or `uv add <pkg>` only when adding a project dependency (only bare `pip` is code-blocked).
- **External git repos:** clone to `${PROJECT_TMP_DIR}/` with `--depth 1` (sparse checkout when narrow) instead of web-fetching; explore locally.
