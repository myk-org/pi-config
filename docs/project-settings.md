# Project Settings Internals

How project-level settings are defined, resolved, and consumed. For the user-facing key reference — every setting
with its type, default, and environment variable — see [Configuration & Settings](configuration.html). This page
covers the machinery underneath: the schema source, the CLI, prompt injection, and the settings TUI.

## Settings Files and Resolution

Project settings live in `.pi/pi-config-settings.json` (in `cwd`, enclosing project directories,
or the repository root); a global fallback lives at `~/.pi/pi-config-settings.json`. Values
resolve nearest project file → enclosing ancestor project files → environment variable → global
file → default (`global_only` keys skip all project layers and resolve environment variable →
global file → default).

**Bottom-to-top directory inheritance:** `resolveSetting()`, `GET /api/settings`, `settings_get`,
`/pi-config-settings`, PiDash Settings, and `myk-pi-tools settings` walk bottom-to-top on
canonical (`realpath`) directories starting from `cwd` itself — working identically for plain
nested folders and nested git repositories (via either `cwd` or `git -C <nested-repo>`). Nearest
settings win per key (`Y > X > ... > env > global > default`): if folder `Y` inside `X` defines
`.pi/pi-config-settings.json`, `Y`'s keys win and unset keys fall back to `X`; if folder `Z`
inside `X` has none, `X`'s settings apply. Out-of-tree linked git worktrees also append their main
checkout root (and its bounded ancestors) after `cwd`'s directory chain when not already visited
and within the same isolation boundary. The walk stops strictly before `$HOME` and the OS account
home directory (`os.userInfo().homedir` / POSIX `pwd.getpwuid`, so overriding `HOME=/tmp/...`
never leaks the real `~/.pi` as a project layer), any `.pi` directory component (isolating
`.pi/tmp/` and `.pi/sandboxes/`), OS temp roots (`tmpdir()`, `/tmp`), `GIT_CEILING_DIRECTORIES`,
and `/`.
Ancestor reads never trigger legacy `.jsonc` migration (only `cwd` itself and its own repository root migrate). Because walk-up uses canonical realpaths,
a symlink inside `X` pointing to an external path walks from the real target and never inherits
`X`'s settings. Project-scope writes (`getSettingsPath`, `getFilePathForScope`, `updateSetting`,
`/pi-config-settings`, `settings_set`) and repository-level security readers (`tool_permissions`,
`restricted_folders`, `dangerous_command_allowlist`, `outside_cwd_allowlist`) stay unified on
`resolveRepoRoot(cwd)/.pi/pi-config-settings.json` so saved security rules always apply, a
subfolder adding an unrelated key cannot drop repo protections, and writes never mutate enclosing
parent repositories or blocked stop directories.

**Security exception (`outside_cwd_access`):** resolves with most-restrictive-wins
precedence (`deny > ask > allow`) across global and all enclosing project layers (plus inherited
`PI_CWD_BOUNDARY_MODE` in subagent/peer children) so neither a project nor a nested repository can
weaken a stricter parent or global restriction. Its paired allowlists (`outside_cwd_allowlist` for external paths and
`outside_symlinks_cwd_allowlist` for symlinks inside `cwd`) are agent-edit protected,
and honor global entries plus **untracked** project settings only (mirroring
`dangerous_command_allowlist`). When a global value is deep-equal to the schema default and neither project nor env
overrides it, resolvers report source `D` rather than `G` so TUI/PiDash badges and `only_overrides`
filters stay focused on real overrides.

On interactive top-level `session_start`, `ensureGlobalSettingsDefaults()` inserts any
`settings-keys.json` keys missing from `~/.pi/pi-config-settings.json` with their schema defaults
under the cross-process settings lock without modifying or deleting any existing key. It skips
completely when 0 keys are missing (zero disk or backup churn), when the existing settings file is
malformed JSON (logs a warning and leaves the file untouched), or when running as a subagent child
(`PI_SUBAGENT_CHILD=1`), supervised COMS peer (`PI_COMS_SUPERVISED_PEER=1`), headless session, or
test process pointing at a real `HOME`.

Before each write, the previous version of the file is kept next to it as `pi-config-settings.json.bak.1`,
`.bak.2` and so on. `settings_backup_count` (`PI_SETTINGS_BACKUP_COUNT`, default `5`, at most `20`) sets how many
are kept; `0` turns backups off.

`pi-config-settings.json` is the only settings filename read or written (issue #1086). A legacy
`pi-config-settings.jsonc` used to win over the `.json` file, which silently hid settings written to
`.json` — including `dangerous_command_allowlist` entries added by an approval, so the gate started
prompting for commands it had already allowed. The legacy file is handled once: if its `.json`
counterpart is absent its parsed content is written to `.json` — published by an atomic rename, so a
concurrent reader never parses a partial file — and the file is renamed to
`pi-config-settings.jsonc.migrated`; if `.json` already exists it is left alone and ignored; if it
cannot be parsed it is refused, never overwritten (same contract as a corrupt settings file), and
settings writes to that directory are refused until the file is repaired so a fresh `.json` cannot
bypass it; a legacy file that git tracks or that is a symlink is never migrated, because a clone
could otherwise ship a tracked `.jsonc` and have it laundered into the untracked `.json` that
`projectSettingsTrust` accepts. That tracked-file refusal applies to the project scope only: a
home directory cannot be attacked by a repo shipping a file, and refusing there would break a
linked `~/.pi`. The migration logs paths only, never values.

See [Configuration & Settings](configuration.html) for the full resolution walkthrough.

## `settings-keys.json` Is the Single Source of Truth

All setting keys, types, env vars, and defaults are defined in `settings-keys.json` at the repository root. Both
the TypeScript extension and the Python CLI derive from this single file, so the two implementations cannot drift
apart. When adding a key, edit `settings-keys.json` first — never hardcode defaults in either implementation.

## CLI

```bash
uvx myk-pi-tools@latest settings get                   # all keys as JSON
uvx myk-pi-tools@latest settings get dco use_worktrees # specific keys
```

## Agent Prompt Injection

Use `{{SETTINGS:key1,key2}}` in agent `.md` files to inject resolved values at prompt assembly time. The
placeholder is replaced by `substituteSettingsPlaceholders` in `rule-placeholders.ts` before the system prompt
reaches the model, as a JSON object of the resolved values.

This is **not** the same pipeline as orchestrator rules. Agents only get `{{SETTINGS:…}}` JSON injection; rules
use conditional assembly — `{{IF:}}` / `{{IFNOT:}}` blocks, comparison literals, and whole-file
`requires_setting` / `requires` frontmatter gates. See [Rules and Layers](rules-and-layers.html) for the full
conditional grammar and the distinction between the two mechanisms.

Never instruct agents to read `pi-config-settings.json` manually.

## Settings TUI

The zero-arg `/pi-config-settings` slash command opens an interactive TUI overlay for editing settings.
For what it looks like from the user side, see [Configuration & Settings](configuration.html); the internals:

- **Two scopes:** `project` (writes to `<repo>/.pi/pi-config-settings.json`) and `global` (writes to `~/.pi/pi-config-settings.json`). Press Tab to switch. The screen shows the active scope by color: green for the project, blue for global. PiDash uses the same colors.
- **Global-only keys:** On the `Project` tab, settings with `global_only: true` (such as `coms_peer_sandbox` and `coms_max_concurrent_peers`) render dimmed with the words `global only`; attempting to edit or delete them shows an inline warning banner inside the overlay instead of writing to project scope or hiding the error behind the overlay.
- **Source indicators:** Each setting shows where its value comes from: `project`, `environment`, `global` (differs from the default), `default`, or `project + global` for the lists that are joined.
- **Smart pickers:** Provider and model fields (`agent_provider`/`agent_model`, `internal_operations_provider`/`internal_operations_model`, `decision_model_provider`/`decision_model_id`, `advisor_model`, `backup_models`, and the model tiers) use fuzzy-searchable `SelectList` pickers from `ctx.modelRegistry` in `/pi-config-settings` (settings that hold a full `provider/model-id` ask for the provider, then the model; `/cron` uses the same picker) and `<select>` dropdowns in PiDash `SettingsPanel` (falling back cleanly to text inputs when no models are available). Changing a paired provider automatically clears its corresponding model key in the same scope across the TUI, `settings_set`, and PiDash, and `/api/settings` exposes `pickers` (`providers`, `models`, `pairedModelKeys`).
- **Agent overrides:** Nested per-agent provider/model editor.
- **Secret masking:** Keys matching `token|secret|password|auth` are masked in the list and never prefilled in the editor.
- **Write format:** The TUI writes plain JSON (atomic write-then-rename) to the scope's settings file.
  Comments in the written file are lost on write, by design; the shipped `pi-config-settings.example.json`
  is the reference.
- **Immediate save:** Each change writes immediately with `clearSettingsCache()`.
- **Peers category defaults & host hardware hint:** `coms_auto_start` (`PI_COMS_AUTO_START`, default `true`), `coms_peer_sandbox_{cpus,memory,pids_limit}`, and `coms_max_concurrent_peers` (`0` = unlimited, default `5`, `global_only: true`) live in the `Peers` category (exposed automatically in `/pi-config-settings`, PiDash `SettingsPanel`, `settings_get`/`settings_set`, `GET /api/settings`, and `myk-pi-tools settings`). When viewing the `Peers` category or searching those resource keys, both `/pi-config-settings` and PiDash `SettingsPanel` display a startup-cached host hardware hint (`Host: <cpus> CPUs · <totalMemoryGb> GiB RAM`, also returned as `hostResources` on `GET /api/settings`).
- **Zero-to-disable integer bounds (`allow_zero`):** `settings-keys.json` supports `"allow_zero": true` alongside `min`/`max` on `int` keys (used by `auto_compact_threshold_pct`, valid `0` or `20`–`99`), enforced consistently across `project-settings.ts`, `settings-tui-submenus.ts`, `myk_pi_tools/settings/commands.py`, and PiDash `SettingsPanel`.
- **Session Auto-AFK timeout (`Interface & Notifications` category):** `auto_afk_minutes` (`PI_AUTO_AFK_MINUTES`, `int`, default `0` = disabled, range `0`–`1440`, `global_only: true`) configures the global prompt inactivity timeout that safely discards/denies unanswered `ask_user`, bridged approval/selection, and `settings_set` prompts and activates presence-only global AFK (`~/.pi/afk.json`) across sessions until real user input in any interactive session clears it.
- **Discord ask forwarding delay (`Interface & Notifications` category):** `discord_ask_delay_minutes` (`PI_DISCORD_ASK_DELAY_MINUTES`, `int`, default `1`, range `0`–`60`) delays forwarding interactive `ask_user`/approval prompts to Discord (`0` = immediate), resolved live per session `cwd` (`project > env > global > default`) so prompts answered in the TUI within the delay window cancel cleanly without pinging Discord. Exposed on `/api/discord` (`askDelayMinutes`) and in PiDash `DiscordStatusSection`.
- **Decision Model (`Helper Models` category):** `decision_model_enabled` (`PI_DECISION_MODEL_ENABLED`, `bool`, default `false`), `decision_model_provider` (`PI_DECISION_MODEL_PROVIDER`, `string`, default `""`), `decision_model_id` (`PI_DECISION_MODEL_ID`, `string`, default `""`), and `decision_model_timeout_ms` (`PI_DECISION_MODEL_TIMEOUT_MS`, `int`, default `2500`, range `500`–`30000`) configure the opt-in shared decision-model client (`extensions/shared/decision-model.ts`). All four keys are editable in both terminal `/pi-config-settings` and PiDash `SettingsPanel` (no terminal-only lockout) — with `decision_model_provider` and `decision_model_id` using classifier-specific pickers (always including `google` / `gemini-decision-2` with custom entry rather than chat models, and automatically clearing `decision_model_id` when `decision_model_provider` changes) — and surfaced on `/api/decision-model`, `/api/settings` (`decisionModel`, `pickers`), `/api/security` (`decision_model`), and PiDash's collapsible `DecisionModelSection`.
- **Status Page settings (`Status Page` category):** `statuspage_enable` (`PI_STATUSPAGE_ENABLE`, default `true`), `statuspage_port` (`PI_STATUSPAGE_PORT`, default `47145`), `statuspage_ai_reviewer` (`auto` | `qodo` | `coderabbit` | `both` | `off`, default `auto`), `statuspage_e2e_gate` (`auto` | `required` | `advisory` | `off`, default `auto`), `statuspage_stage_branch` (`auto` | `off` | `<branch>`, default `auto`), and `statuspage_required_checks` (`string_list`, default `[]`) configure the built-in Status Page daemon and Layer 2 readiness gates.
- **UI widget, overlay, & notification settings (`Interface & Notifications` category):** `widget_tasks_shortcut` (`alt+t`), `widget_coms_shortcut` (`alt+c`), `widget_all_shortcut` (`alt+w`), `qa_overlay_shortcut` (`alt+q`), and `background_key` (`ctrl+b`) use free-text `InputSubmenu` (empty string disables the shortcut), `widgets_default_mode` (`expanded` | `collapsed`) uses `SelectSubmenu`, and `desktop_notifications` (`PI_DESKTOP_NOTIFICATIONS`, default `true`) toggles Linux `notify-send` desktop alerts globally or per project (taking effect immediately). Changes to shortcuts take effect after `/reload` (`background_key`: at once).

Files: `extensions/orchestrator/settings-tui.ts`, `settings-tui-helpers.ts`, `settings-tui-submenus.ts`.

## Module

`extensions/orchestrator/project-settings.ts`

## Related Pages

- [Configuration & Settings](configuration.html) — the full settings key reference and resolution order.
- [Rules and Layers](rules-and-layers.html) — how rules consume settings through conditionals and frontmatter gates.
- [Async & Runtime Internals](async-internals.html) — extensions driven by these settings.
