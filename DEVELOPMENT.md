# Development Guide

## Testing Extensions Locally

To test changes to extensions without installing them:

```bash
pi -ne -e ~/git/pi-config/extensions/orchestrator/index.ts
```

| Flag | Purpose |
| --- | --- |
| `-ne` | Disables extension discovery so the installed version doesn't conflict |
| `-e <path>` | Loads the extension from a local file for this session only |

> **Note:** `-ne -e` only loads your extension in the **parent** process.
> Subagent child processes load the **installed** version from `~/.pi/agent/`.
> To test changes that affect child processes, deploy locally with `development/deploy-all.sh`
> (or run `pi update npm:pi-orchestrator-config` for published releases).

## Building Extensions

Pre-compile extension sources to native ESM before packaging (`prepack`) or local deployment:

```bash
npm run build:extensions
```

This compiles `extensions/**/*.ts` -> `extensions-dist/**/*.js` plus a single
`extensions-dist/index.mjs` barrel (gitignored). `development/deploy-extensions.sh` and
`development/deploy-all.sh` run this build automatically.

> **Note:** `development/deploy-extensions.sh` deploys `extensions-dist/` atomically in place and
> syncs `package.json`'s `pi` manifest (including cache-busted `build-id.json` so `/reload` picks up
> newly deployed code). If you later switch back to an older pre-#2042 branch whose
> `deploy-extensions.sh` predates `extensions-dist/`, run `pi update npm:pi-orchestrator-config`
> (or remove `$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config/extensions-dist` and restore
> `pi.extensions` to `["./extensions"]`) so Pi reloads raw `.ts` sources.

## Local Deployment (`development/deploy-*.sh`)

Local contributor scripts under `development/` copy repository edits into the npm-installed
`pi-orchestrator-config` package (`~/.pi/agent/npm/node_modules/pi-orchestrator-config`) and reinstall
the `myk-pi-tools` Python CLI so live sessions and subagent child processes pick up local changes
immediately.

| Script | What it deploys |
| --- | --- |
| `development/deploy-all.sh` | Runs all scripts below in order (building and deploying `extensions-dist/` via `deploy-extensions.sh`), then writes `.pi/run/reload.flag` once so the watching session in this checkout reloads (run `/reload` in any other open sessions) |
| `development/deploy-extensions.sh` | Builds (`npm run build:extensions`) and deploys `extensions-dist/`, extension `.ts`/`.mjs` sources, `settings-keys.json`, `Containerfile.peer`, and `scripts/*` (prunes deleted files and writes `.pi/run/reload.flag`), and restarts this install's host `statuspage_server.py`, through its user service when that runs it |
| `development/deploy-pidash.sh` | Installs UI deps if needed, builds `extensions/pidash/pidash-ui`, deploys PiDash files/scripts, and restarts this install's `pidash-server` |
| `development/deploy-pidiff.sh` | Installs UI deps if needed, builds `extensions/pidiff/pidiff-ui`, deploys PiDiff files/scripts, and restarts this install's `pidiff-server` |
| `development/deploy-agents.sh` | `agents/*.md` and `agents/_partials/*.md` (removes stale files) |
| `development/deploy-prompts.sh` | `prompts/*.md` and `templates/*.md` (removes stale files) |
| `development/deploy-rules.sh` | `rules/*.md` (removes stale rules) |
| `development/deploy-skills.sh` | `skills/*` (removes stale skills) |
| `development/deploy-python.sh` | Reinstalls `myk-pi-tools` via `uv tool install --force .` |
| `development/deploy-remote.sh` | With a remote hub (`pi_ws_remote_url`): deploys the hub, PiDash, PiDiff and the Status Page to its machine, see below |

### Servers on another machine

`deploy-all.sh` reads the current settings on every run. With a local hub everything is deployed to this computer. With
a remote hub (`pi_ws_remote_url` or `PI_WS_REMOTE_URL`) the session code is deployed here, and `deploy-remote.sh`
deploys the four servers to the machine in that address:

1. It stops here when the servers already run the same code, so a change that does not touch them does not restart them.
2. It packs the checkout, copies the package over SSH and installs it in `~/.pi/stage-servers`. The installed release is
   not changed, so Pi sessions on that machine keep it.
3. It restarts the service of the hub (or the four services of an older release) from the test build and checks each server. When one does not answer, the servers go back
   to the installed release.

The services use the test build until another release is installed on that machine.
`development/deploy-remote.sh --rollback` goes back at once and removes the test build.

It needs `ssh <machine>` without a password, Linux with systemd and `/pi-service on` on that machine, and it deploys only
from the main checkout on branch `stage`. If SSH knows the machine under another name, run
`development/deploy-remote.sh <ssh-host>`.

`development/` is excluded from the published npm tarball (`package.json` `files`) and from scoped
releases (`release-map.toml` `exclude-paths`), and is exempted from `enforce_agent_routing`. Keep local
scratch files and test plans under gitignored `.dev/`.

## Releases

Releases run via `/release` (see README "Scoped releases" for the full picture). This repo
has a `release-map.toml`, so releases are **scoped**: only packages that changed since their
own last registry-published version get bumped and released; the rest stay put.

- `myk-pi-tools release plan` — read-only detection of what changed (run it anytime);
  it also reports unmapped changes (files that belong to no package) so nothing
  ships-nowhere silently
- `/release` decides per-package versions with you, then bumps via `release bump-scoped`
- Each package versions from its own registry history; tags are per-package
  (`<name>@<version>`) and each shipped package gets its own GitHub release
- Without a map (any other repo), `/release` is the standard lockstep flow — unchanged

Contributors don't need to do anything release-specific: conventional commits
(`feat:`, `fix:`, `BREAKING CHANGE:`) drive the version decisions, and the map's
`paths`/`exclude-paths` decide which package a change belongs to. If you add a new
top-level source directory, check that `release-map.toml` maps it to a package.

## Running Tests

```bash
# Linting / pre-commit checks
prek run --all-files

# All suites (Python + Node)
tox

# Python tests
uv run --group tests pytest

# Node tests
node scripts/run-guarded-tests.mjs node --import tsx --test --test-concurrency=4 "tests/node/**/*.test.ts"

# AST architecture boundary gate (enforces layer import boundaries via scripts/check-architecture.mjs)
npm run check:arch

# TypeScript type-check gate (strict tsc --noEmit, all 7 projects incl. tests/node via tsconfig.tests.json)
npm run typecheck
npm run typecheck:tests
```

Additional workspace test suites, `withSubagentChildEnv` hygiene, `npm pack` packaging rules, published-install
invariants, and local `pi-docsite` preview instructions live in `contributing/testing-and-packaging.md`.

## Debugging a Sandboxed COMS Peer Container

When supervised COMS peers run with `coms_peer_sandbox: "podman"` (`sandbox: "podman"`), container names follow
`pi-peer-<project>-<cname>-<hash8>` (shown by `coms_peers` and `/coms`). Open an interactive shell inside a running peer
container with:

```bash
podman exec -it <container> bash
```

Useful debug commands inside the container:

```bash
ps aux | grep pi              # Find stuck pi/subagent processes
pkill -f 'pi.*--mode.*json'   # Kill stuck subagent processes
cat .pi/tmp/worker-*/status.json  # Check async agent status
```

## Python Dependencies

Never use `pip` directly — always use `uv`:

```bash
uv add <package>        # Add dependency
uv run <command>        # Run with managed deps
uvx <tool>              # Run a tool
```
