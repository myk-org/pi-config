# Installation & Quickstart

Get pi-config installed, configure your project, start the local daemons, and run your first agent workflow so you can automate repository tasks in under a minute.

## Prerequisites

- Node.js (>= 22; the Pi standalone installer can install Node.js 22.19+ when needed)
- Git installed and configured
- `pi` >= 1.11.0 (install with `curl -fsSL https://pi.dev/install.sh | sh`)
- `uv` (Python package manager; auto-installed by `scripts/install.py` on Linux and macOS)

> [!NOTE]
> pi-config requires pi **1.11.0 or newer**, because the orchestrator and sidecar rely on Pi 1.11.0 APIs natively without pre-floor compatibility shims. On an older version, pi-config surfaces an upgrade error on session start.
>
> The official standalone installer (`https://pi.dev/install.sh`) pins dependencies, enables `pi update`, and can install Node.js 22.19+ when needed, avoiding root-owned global npm prefix permission errors.

## Quick Example

```bash
# Install everything non-interactively
uv run scripts/install.py --all

# Start a session, then in the chat:
# /pidash start
# /pidiff start
# /scout-and-plan Review the authentication module and propose a migration plan to JWT.
```

## Step-by-Step Guide

### 1. Install pi-config and tooling

Run the interactive installer (recommended). It registers `npm:pi-orchestrator-config` and verifies `settings.json["packages"]`, configures global git excludes, and offers `prek`, `agent-browser`, `trail` (`@trailhq/trail-code`), agent-browser Chromium, and optional workflow CLI tools (`qodo`, `rtk` with SHA-256 verification and `RTK_TELEMETRY_DISABLED=1`, `gh`, `rex`, and `podman` on Linux via `dnf`/`apt-get`). Users who want LSP diagnostics can install community Pi packages such as `pi-lens` from [pi.dev/packages](https://pi.dev/packages) via `pi install`:

```bash
uv run https://raw.githubusercontent.com/myk-org/pi-config/main/scripts/install.py
```

Follow the prompts to select packages. To skip prompts and install everything available:

```bash
uv run scripts/install.py --all   # from a pi-config checkout
```

> [!NOTE]
> On Linux and macOS, `scripts/install.py` auto-installs missing `uv` (`https://astral.sh/uv/install.sh`) and `pi` (`https://pi.dev/install.sh`, which pins dependencies, enables `pi update`, and can install Node.js 22.19+ when needed) over HTTPS to a `0o700` temp file. If `pi` still cannot be installed, the installer exits.
>
> In `--all` mode, missing soft prerequisites (`git`, `node`, `uv`) log a warning and let installation continue with limited features without interactive prompts or `questionary`. Only `prek` requires `uv` during installation; `myk-pi-tools` runs on demand via `uvx myk-pi-tools@latest`, and the other steps require Node.js.

**Pi package only (manual):** if you already have `pi` installed and want only the pi package with no git clone:

```bash
pi install npm:pi-orchestrator-config
```

When it finishes, start a session:

```bash
pi
```

### 2. Add project settings

Create `.pi/pi-config-settings.json` in your repository root — it is the only settings filename read:

```json title=".pi/pi-config-settings.json"
{
  "commit_trailer": "Assisted-by",
  "dco": true,
  "dream_interval_hours": 3
}
```

> **Note:** Project settings override global defaults for the current repository. See [Configuration & Settings](configuration.html) for the full option list.

Prefer not to hand-edit JSON? Open the settings TUI from any session and edit the same keys with arrows and search:

```text
/pi-config-settings
```

### 3. Start the background daemons

Inside an active `pi` TUI session:

```text
/pidash start
/pidiff start
```

- `/pidash start` launches the web dashboard (default `http://localhost:19190`).
- `/pidiff start` launches the diff viewer for all projects (default `http://localhost:19290`).

Check daemon state anytime:

```text
/pidash status
/pidiff status
```

> **Tip:** Open the dashboard URL from the status output to monitor sessions and background work. See [Using the Web Dashboard](using-the-web-dashboard.html).

### 4. Run your first workflow

```text
/scout-and-plan Review the authentication module and propose a migration plan to JWT.
```

This chains a scout pass (find relevant code) into a planner pass (implementation plan) without writing changes yet. For creating and routing specialists, see [Managing Custom Agents](managing-custom-agents.html).

## Advanced Usage

### Install only what you need

| Mode | Command | Behavior |
|------|---------|----------|
| Interactive (recommended) | `uv run https://raw.githubusercontent.com/myk-org/pi-config/main/scripts/install.py` | Auto-install missing `uv`/`pi`, register and verify `npm:pi-orchestrator-config`, configure git excludes, and step through optional tools (`uv run scripts/install.py` from a checkout) |
| Non-interactive | `uv run scripts/install.py --all` | Auto-install missing `uv`/`pi`, select available tools (including `podman` on Linux via `dnf`/`apt-get`), and warn and continue on missing soft prerequisites without `questionary` |
| Pi package only (manual) | `pi install npm:pi-orchestrator-config` | Extensions, agents, prompts, skills, rules — nothing else |

The installer can also add `.pi/` and `.worktrees/` to your global git excludes file so local agent data is not committed.

### Configure via environment variables

Skip the settings file when you prefer env vars. Resolution order:

1. `.pi/pi-config-settings.json` (project)
2. `~/.pi/pi-config-settings.json` (global)
3. Environment variables (for example `PI_DREAM_INTERVAL_HOURS=3`, `PI_PIDASH_PORT=19190`)
4. Built-in defaults

See [Configuration & Settings](configuration.html) for keys and env var names. For CLI utilities used by review and memory workflows, see [myk_pi_tools CLI Reference](cli-reference.html).

### Update pi through your own package manager

`pi update` installs a new release with a global npm install. Wrapper installs (mise, pnpm, nix) need their own command instead:

```bash
export PI_SELF_UPDATE_COMMAND="mise use -g npm:{packageName}@{version}"
```

`pi update` runs the command only when pi.dev reports a newer release, substituting `{packageName}`, `{version}`, and `{installSpec}`. The value is split on spaces, so use the `selfUpdateCommand` setting in `~/.pi/agent/settings.json` when an argument contains spaces — it takes an argv array and the environment variable wins over it.

### Keep project data out of git

| Method | Command |
|--------|---------|
| Preferred | `git config --global core.excludesfile ~/.config/git/ignore && echo ".pi/" >> ~/.config/git/ignore` |
| Manual | Append `.pi/` (and `.worktrees/` if you use worktrees) to whatever `git config --global core.excludesfile` points at (`~/.config/git/ignore` when unset) |

> **Tip:** The installer Environment Setup step can configure these entries for you.

## Troubleshooting

- **"Cannot continue without pi":** Run `curl -fsSL https://pi.dev/install.sh | sh`, confirm `pi` is on your `PATH`, then re-run the installer.
- **"pi-config requires Pi >= 1.11.0, but Pi X is installed":** Run `pi update` (or `curl -fsSL https://pi.dev/install.sh | sh`), then restart Pi.
- **Daemon fails to start:** The hub starts PiDash, pidiff and the Status Page, so run `/pi-ws status` first, then `/pidash status` or `/pidiff status`. The logs are `~/.pi/logs/pi-ws-server/daemon.log`, `~/.pi/pidash-server.log`, `~/.pi/pidiff-server.log` and `~/.pi/statuspage-server.log`.
- **pidash says TUI-only:** Start daemons from an interactive `pi` session, not a headless/CLI-only mode.
- **Pre-commit / formatting failures:** Run `prek run --all-files` to apply fixes, then retry the commit.

## Related Pages

- [Configuration & Settings](configuration.html)
- [Using the Web Dashboard](using-the-web-dashboard.html)
- [Built-in Workflow Commands](built-in-workflows.html)
- [Creating Slash Commands](custom-slash-commands.html)
- [myk_pi_tools CLI Reference](cli-reference.html)
