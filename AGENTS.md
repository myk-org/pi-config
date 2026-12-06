# Pi Config — Repo Contributor Rules

## Commands

- Fresh checkout / Podman sandbox Node deps (needed before TS tests or commits):
  `npm install --no-audit --no-fund --legacy-peer-deps && npm --prefix extensions/pidash/pidash-ui install --no-audit --no-fund --legacy-peer-deps`
- Pre-commit verify (1× workflow): run targeted tests for changed files + `uv run --group tests pytest` (when Python/docs
  changed), then let `git commit`'s installed `prek` hook run staged gates once
- Full repo verify (non-commit / release): `tox` (runs root Python + Node + sidecar + `packages/pi-docsite` Python/JS suites,
  `check:arch`, `check:test-isolation`, and `typecheck`); add `prek run --all-files` only if linters/secret scanners did not run
  via commit hooks (note: `uv run --group tests pytest && prek run --all-files` omits `packages/pi-docsite/tests`)
- All tests: `tox`
- Pre-commit hooks (all files): `prek run --all-files`
- Python tests: `uv run --group tests pytest`
- Docsite tests (`packages/pi-docsite/`): `uv run --group docs --group tests pytest packages/pi-docsite/tests` and
  `node scripts/run-guarded-tests.mjs node --import tsx --test --test-concurrency=4 "packages/pi-docsite/tests/js/**/*.test.ts"`
- Node tests (guarded): `node scripts/run-guarded-tests.mjs node --import tsx --test --test-concurrency=4 "tests/node/**/*.test.ts"`
- Sidecar TS tests (required for `extensions/{providers,shared}/`):
  `node scripts/run-guarded-tests.mjs node --import tsx --test --test-concurrency=4 "packages/pi-sidecar/tests/test_ts/*.test.ts"`
- Architecture boundary gate (AST): `npm run check:arch`
- Test isolation gate (zero-dep): `npm run check:test-isolation`
- TypeScript gate (all 7 projects): `npm run typecheck` (test-only: `npm run typecheck:tests`)

## Definition of Done

1. All gates exit 0: Python tests (`uv run --group tests pytest`, plus `packages/pi-docsite/tests` when `packages/pi-docsite/`
   changed) and the `prek` gates (`node-tests`, `sidecar-tests`, `tsc-typecheck`, `check-arch`, `check-test-isolation`, and
   linters). Before `git commit`, run targeted tests for changed files + `uv run --group tests pytest` (when Python/docs/feature-table
   files changed), and let `git commit`'s installed `prek` hook run the staged full gates **once** (never chain
   `prek run --all-files` + `tox` + `typecheck` right before committing). Use `tox` (plus `prek run --all-files` when linters
   have not run) for non-commit full-repo verification.
2. Update docs when code/features change:
   - New, changed, or removed feature/command/tool → `docs/features.md` + `README.md` feature table (sync enforced by `tests/python/test_features_doc.py`);
     new prompt template → `docs/features.md` + `README.md` prompt table; new CLI tool/dep → `docs/features.md` + `README.md` tools table.
   - New/modified extension module → `contributing/repo-structure.md`; new/removed agent → `contributing/repo-structure.md` +
     `rules/10-agent-routing.md` + `rules/50-agent-bug-reporting.md`; dev workflow → `DEVELOPMENT.md`.
3. **LLM-facing capability is TAUGHT, not just built:** document new tools, params, keys, or modes in BOTH `rules/` (injected every
   turn) and the tool/schema description (`docs/` alone is for humans).
4. **PiDash TUI Parity (MANDATORY):** every new user-facing feature, slash command, overlay, tool output, or TUI view change MUST
   also be reflected in PiDash (`extensions/pidash/`) in the same PR — collapsible by default, never hiding or truncating data when
   expanded, with a visible Copy button on every section.
5. **PiDash Loopback `/api/*` Exposure (MANDATORY):** whenever a PR adds or changes observable `pi-config` runtime state or features
   (peers, worktrees, tasks, agents, crons, settings, memory, review, trail, skills, daemons, security, sandboxes, etc.), it MUST
   also expose or update that state on PiDash's loopback-only read-only `/api/*` JSON surface (`scripts/pidash-api.ts`) in the same PR
   so external scripts and dashboards share one authoritative source of truth (never importing `@earendil-works/*` or `typebox` at
   runtime, never leaking secrets or private tool outputs).
6. **Installer & Podman Container Tool Parity (MANDATORY):** whenever a PR adds, changes, or removes any external CLI tool or
   binary used by `pi-config`, it MUST update BOTH `scripts/install.py` (optional selectable step in interactive mode, included in
   `--all` — or removed cleanly when dropped) AND `Containerfile.peer` (built once into the cached Podman peer image via
   `install.py --all`, with matching `PATH`/`ENV` and host auth/config mirroring in `scripts/podman-peer-image.mjs` and
   `scripts/podman-peer-entrypoint.sh` when applicable — or removed cleanly when dropped) in the same PR.
7. Commit as `type(scope): description`.

## Logging Requirements

All new/modified runtime code (extensions, sidecar, CLI, scripts) MUST log via `createLogger` (`info` key events, `debug` internal
flow, `warn` recoverable issues, `error` failures) — use `createLogger`, never `console.*`.
**Exempt:** static browser assets under `*/renderer/static/` (use `console.*`) and test files (`createLogger` only when injecting a required logger, never in assertions).

## When Working On... (Navigation)

- **Repository layout & module inventory:** `contributing/repo-structure.md`
- **Workspace suites, `withSubagentChildEnv`, `npm pack`, published installs, & docs preview:** `contributing/testing-and-packaging.md`
- **pi-sidecar workspace, HTTP/Python API, `cost_usd`, & session `api_key` contracts:** `docs/pi-sidecar.md`, `contributing/testing-and-packaging.md`
- **Task completion contract (`assignee: "user"`, `completedBy`, `completionNote`, storage):** `docs/commands-and-tools.md`, `docs/configuration.md`
- **Agents, routing, conflict handoff (`conflict-resolver`), & model overrides:** `docs/managing-custom-agents.md`, `contributing/enforcement-honesty-map.md`
- **Rules layers, conditional assembly (`{{IF:...}}`), & `settings-keys.json`:** `docs/rules-and-layers.md`, `docs/project-settings.md`
- **Prompts, slash commands, templates, & autocomplete:** `docs/custom-slash-commands.md`, `docs/extension-commands.md`
- **Async internals, oneshot guards, providers restore/thinking-level, & timer lifecycle:** `docs/async-internals.md`
- **Self-reload handshake (`reload.flag` / `reload.pending` / `reload.done`):** `docs/configuration.md#reload-handshake`
- **Daemons (`pidash` / `pidiff`), WebSockets, & lockfiles:** `docs/daemon-and-websockets.md`
- **Inter-agent messaging (`coms` steer, priority, broadcast, origin, queue recovery):** `docs/inter-agent-communication.md`
- **Trail code-map gate (`trail_*`):** `docs/commands-and-tools.md`
- **Memory architecture & enforcement honesty map (`checkRemoteExecBlock`, `*(enforced)*`):** `docs/memory-architecture.md`, `contributing/enforcement-honesty-map.md`
- **MCP (`builtin:mcp`) & stream logging (`log_providers`):** `docs/mcp-servers.md`, `docs/configuration.md`
- **Skill self-improvement (`/adopt-skill`, provenance):** `docs/skill-self-improvement.md`
- **Reviews CLI, `qodo_cli_state`, & mandatory Reviews DB ↔ `extensions/orchestrator/review-learning.ts` coupling:** `docs/automating-code-reviews.md`, `docs/curating-project-memory.md`
- **Local review workflows (`/qodo-review`) & docs site (`docs/*.md` sources only):** `docs/built-in-workflows.md`, `docs/pi-docsite.md`

## Boundaries & When Blocked

- **Blocked:** stop after 3 failed test attempts with full output; fix pre-commit issues directly; check `package.json`/`pyproject.toml` before asking about missing deps.
- **No backwards compatibility below `MIN_PI_VERSION`:** Do not keep compatibility shims, feature-detection fallbacks, or legacy
  code paths for Pi versions older than `MIN_PI_VERSION`. Enforce `MIN_PI_VERSION` with a clear actionable upgrade error and delete
  obsolete pre-floor compatibility code whenever `MIN_PI_VERSION` is bumped.
- **Always:** run targeted tests + `uv run --group tests pytest` (when Python/docs changed) before committing and let
  `git commit`'s installed `prek` hook run the staged full gates once (install via `prek install` if missing; use `tox` for
  non-commit full-repo verification including `packages/pi-docsite/tests`); use `uv run` for Python (never bare `python`/`pip`);
  update `AGENTS.md`/`README.md` when structure, commands, or features change.
- **Ask first:** modifying `rules/` (affects all users) or changing enforcement logic.
- **Never (do this instead):**
  - Never `git add .` — stage explicit file paths.
  - Never `--no-verify`, force push, or commit to `main`/protected branches — fix hooks and work on an issue branch.
  - Never hand-edit generated `docs/*.html` or run `pi-docsite` in PRs — edit `docs/*.md` and let `.github/workflows/docs.yml` build on `main`.
  - Never edit `.pi/pi-config-settings.json(c)` or `~/.pi/...` settings via agent tools (`dangerous_command_allowlist` protection;
    code-enforced) — ask the user to update settings via `/pi-config-settings`.
