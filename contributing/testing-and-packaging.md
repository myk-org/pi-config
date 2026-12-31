# Testing, Packaging, and Docs Preview

Contributor reference for workspace test suites, test-environment hygiene, npm packaging, published-install
invariants, and local docs preview.

## Workspace Test Suites & Sidecar Checks

- **Core suites:** `tox`, `uv run --group tests pytest`,
  `node scripts/run-guarded-tests.mjs node --import tsx --test --test-concurrency=4 "tests/node/**/*.test.ts"`, and
  `npm run typecheck` (strict across all 8 TypeScript projects including `tests/node/**/*.ts` via
  `tsconfig.tests.json`; test-only: `npm run typecheck:tests`).
- **pi-sidecar (`packages/pi-sidecar/`):** Required whenever changing `extensions/{providers,shared}/`:
  run
  `node scripts/run-guarded-tests.mjs node --import tsx --test --test-concurrency=4 "packages/pi-sidecar/tests/test_ts/*.test.ts"`,
  preserve shared types and re-exports
  consumed by `packages/pi-sidecar/src/sessions.ts`, and run `.pi/skills/sidecar-test/` before release.
  Full HTTP and Python API contracts live in `packages/pi-sidecar/README.md`,
  `packages/pi-sidecar/CONSUMER-GUIDE.md`, and `docs/pi-sidecar.md`.
- **Other workspaces:** `packages/pi-vertex-claude/test/` (vitest), `packages/pi-docsite/tests/`, and
  `extensions/pidiff/pidiff-ui` (npm workspace providing React for Node `pidiff-ui` tests). Shared TUI
  fakes live in `tests/node/helpers/`.

## Test Environment Hygiene

No test suite may depend on ambient environment variables for asserted behavior:

- Wrap synchronous tool registration in `withSubagentChildEnv` (`tests/node/helpers/subagent-env.ts`).
- Assert `assert.ok(tool)` immediately after registration.
- Never wrap async test bodies in `withSubagentChildEnv`.
- Cover `PI_SUBAGENT_CHILD=1` behavior in its own dedicated test.
- Unit tests use no real files, ports or programs. When the code under test needs them, make
  `import "../helpers/memory-machine.js";` the first import: files and network then live in memory, and no program starts.
  `check:test-isolation` requires it in `tests/node/coms/` (rule `real-machine`).

### Test files must end on their own

Never run the tests with `--test-force-exit`: a test process then exits before all its results are sent, and the run passes without them.
`scripts/run-guarded-tests.mjs` refuses the option, and a test file that exits with unsent results for another reason (such as `process.exit()`) fails.
When a test file does not end, close what keeps it open (a timer, a server, a child process).
The guarded run stops after 20 minutes and names the test files that still run.

### Mechanical Test Isolation

Unit tests must never use a real resource: port, process, file, service or account. They run under a host-isolation harness (`scripts/run-guarded-tests.mjs`, `tests/python/conftest.py`,
and `scripts/check-test-isolation.mjs`) so missing mocks can never touch real host resources or kill live daemons:

1. **Ephemeral `HOME` / `XDG_*` + scrubbed host env:** Every guarded Node run and pytest session gets a fresh
   temporary `HOME`, `USERPROFILE`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME`, `PI_CONFIG_DIR`, and
   `TMPDIR` (cleaned on exit), sets `PI_TEST_ISOLATED=1`, strips all `PI_WS_*`, `PI_STATUSPAGE_*`, `PI_COMS_*`,
   `PI_PEER_*`, `PI_PIDASH_*`, and `PI_PIDIFF_*` host env vars, and preserves `PATH` and `UV_CACHE_DIR`.
2. **Blocked real tools:** A temporary `bin/` directory prepended to `PATH` replaces `pkill`, `podman`, `gh`, `pi`, `ssh`
   and the other tools in `BLOCKED_SHIM_COMMANDS` with shims that print `BLOCKED BY TEST ISOLATION` to stderr and
   exit `126`. Inject a fake, or put your own on `PATH`.
3. **Private network (Node runs on Linux):** Tests get their own network, so no real port or outside host is reachable.
   It needs `unshare`, `ip`, `setpriv` and user namespaces; without them the runner prints a warning.
4. **Leftover-process check (Node runs on Linux and macOS):** A process that a test leaves running is stopped and fails the run.
   A run, or the PiDash UI install before it, that takes longer than 20 minutes is stopped and fails. What a test run still had running is listed.
5. **Before/after host tripwires:** Before and after execution, the harness snapshots real settings files
   (`pi-config-settings.{json,jsonc}`), live host daemon lockfiles (`~/.pi/{pi-ws-server,pidash-server,pidash,pidiff-server,statuspage-server}.lock`
   PIDs and liveness), and `<repo>/.pi/run/reload.flag`. Any mutation, daemon death, or PID change fails loudly.
6. **Static gate (`npm run check:test-isolation`):** Scans all unit tests for hardcoded home paths, direct
   `homedir()` writes, unisolated child envs/git subprocesses, real-repo writes, `unguarded-process-kill`
   (`pkill`/`killall`), `unguarded-ws-hub-register` (`registerWsHub`/`wsHubExtension` lacking `stopProcessFn`
   and isolated `PI_WS_LOCKFILE`), and `real-reload-flag-write` (honoring `test-isolation-ok: <reason>`).

## Packaging & Published-Install Invariants

- **`npm pack` (`package.json` `files`):** Keep explicit daemon scripts (`scripts/pidash-server.ts`,
  `scripts/pidiff-server.ts`, `scripts/pidiff-git-diff.ts`,
  `scripts/daemon-shared.ts`, `scripts/serve-ui.ts`, `scripts/pidash-discord.ts`, `scripts/httpd.py`)
  and UI `src/` + `dist/` (never pack the entire `extensions/pidash/` directory). `prepack` runs
  `npm run build:extension-uis`.
- **Published installs only (npm + PyPI):** User install and runtime rely on published packages only
  (`npm:pi-orchestrator-config`, `npm:@myk-org/pi-vertex-claude`, `npm:pi-web-access`, PyPI
  `myk-pi-tools`; `scripts/httpd.py` reads from `~/.pi/agent/npm/node_modules/pi-orchestrator-config`). Never
  add `pi install git:github.com/myk-org/pi-config`, `git+https` `myk-pi-tools`, or `git clone` of
  `myk-org/pi-config` in `scripts/install.py` (install and migration helpers verified by `tests/python/test_install.py`).
- **CLI in prompts and rules:** Always reference `uvx myk-pi-tools@latest <subcommand>` in prompts and
  rules. Because `uvx` runs published PyPI, verify local CLI fixes against the working tree; release
  scripts use the local build.

- **`@anthropic-ai/claude-agent-sdk` is only a dev dependency:** Its optional platform packages each hold a `claude`
  binary of about 330 MB. The root `overrides` keep them out of this checkout, but `overrides` do not apply to users, so
  `pi-orchestrator-config` must never depend on the SDK. `extensions/claude-sdk/runtime.ts` downloads it without them for
  users who have `claude`. Runtime code imports only types from it. `SDK_PACKAGES` and `devDependencies` must name the
  same versions (tested).

## Dependency Updates

- **Renovate (`renovate.json`)** opens the pull requests: small updates together every Monday, new major versions one by
  one, and the Claude SDK packages as soon as they are out. New versions of Node.js, Python and Fedora wait in the
  Dependency Dashboard issue until someone ticks them.
  At most 5 are open at a time, because each one runs the full checks.
- **Version outside a package file:** Add a `customManagers` entry when you pin a version somewhere Renovate does not
  look, as for `SDK_PACKAGES` and `NODE_VERSION`. A version named in several places must change in all of them at once.
- **Pre-commit hooks** are updated by `pre-commit.ci`, not by Renovate.
- **Check a change of the config:** `npx --package renovate renovate-config-validator --strict renovate.json`

## Docs Site Local Preview

`docs/*.md` files are hand-written sources; `.github/workflows/docs.yml` builds the site on `main` and
`docs-guard.yml` rejects generated output in PRs. Never run `pi-docsite` in a PR or commit generated
`.html`, `llms*.txt`, `search-index.json`, or `assets/`. Inter-page links use `.html` and each page
must have exactly one H1.

To preview locally (discard generated output before committing):

```bash
uv run --package pi-docsite pi-docsite --docs-dir docs --tagline "Agent orchestration for pi: routing, subagents, background work, memory, providers, and sidecar."
```
