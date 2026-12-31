# Pi Config — Repo Contributor Rules

## Commands

- Fresh checkout / Podman sandbox Node deps (needed before TS tests or commits):
  `npm install --no-audit --no-fund --legacy-peer-deps && npm --prefix extensions/pidash/pidash-ui install --no-audit --no-fund --legacy-peer-deps`
- Pre-commit verify (1× workflow): run targeted tests for changed files + `uv run --group tests pytest` (when Python/docs
  changed), then let `git commit`'s installed `prek` hook run staged gates **once** (never chain `prek run --all-files` + `tox` +
  `typecheck` right before committing; install hook via `prek install` if missing).
- Full repo verify (non-commit / release): `tox` (runs root Python + Node + sidecar + `packages/pi-docsite` Python/JS suites,
  `check:arch`, `check:test-isolation`, and `typecheck`); add `prek run --all-files` only if linters/secret scanners did not run
  via commit hooks (note: `uv run --group tests pytest && prek run --all-files` omits `packages/pi-docsite/tests`).
- Python tests: `uv run --group tests pytest`
- Docsite tests (`packages/pi-docsite/`): `uv run --group docs --group tests pytest packages/pi-docsite/tests` and
  `node scripts/run-guarded-tests.mjs node --import tsx --test --test-concurrency=4 "packages/pi-docsite/tests/js/**/*.test.ts"`
- Node tests (guarded — ephemeral `HOME`/`XDG_*` incl. `0o700` `XDG_RUNTIME_DIR`/`PI_CONFIG_DIR`/`TMPDIR`,
  `PI_TEST_ISOLATED=1`, scrubbed `PI_WS_*`/`PI_STATUSPAGE_*`/`PI_COMS_*`/`PI_PEER_*`/`PI_PIDASH_*`/`PI_PIDIFF_*`/`REX_*`,
  exit-126 shims for real tools (`pkill`, `podman`, `gh`, `pi`, `ssh`, …), a private network on Linux, a leftover-process check,
  and real settings/daemon PID/`reload.flag` tripwires). Unit tests MUST NEVER use a real resource (port, process, file, service, account):
  `node scripts/run-guarded-tests.mjs node --import tsx --test --test-concurrency=4 "tests/node/**/*.test.ts"`
- Sidecar TS tests (required for `extensions/{providers,shared}/`):
  `node scripts/run-guarded-tests.mjs node --import tsx --test --test-concurrency=4 "packages/pi-sidecar/tests/test_ts/*.test.ts"`
- Architecture boundary gate (AST): `npm run check:arch`
- Test isolation gate (zero-dep static rules incl. `pkill`/`killall`, `registerWsHub`, and `reload.flag` writes): `npm run check:test-isolation`
- TypeScript gate (all 7 projects): `npm run typecheck` (test-only: `npm run typecheck:tests`)

## Tests: No Useless Tests (MANDATORY, enforced in review)

**The default is no new test.** Add or keep a test only when it protects one of these, and a failure means a user is harmed:

1. **Security:** permissions, guards, authentication, secrets.
2. **Parsers and data formats:** input that can be read wrong.
3. **Data loss:** state changes that can lose, mix up or duplicate data or messages.
4. **Contracts:** protocols, files or output that another program depends on.
5. **A fixed bug:** one test per bug, which fails without the fix.

A test outside this list must not be added. **Each of these is a rule violation, and the fix is always to delete the test:**

- checks wording: messages, titles, labels, help, docs, prompts, rules;
- checks looks: styling, colors, layout, class names, icons, rendered HTML that carries no data;
- checks that a source, HTML, CSS, Markdown or JSON file contains some text;
- checks a settings list, a default value, an incidental count, or that something is registered, exported or "renders"
  (a real limit, such as a quota, and a default that keeps a guard on are reasons 1 and 3: keep those);
- checks logging, a simple wrapper, a getter, or what the type checker already proves;
- only checks that a mock was called, repeats the code under test, or cannot fail;
- covers behavior that another test already covers.

**How many:** one test per behavior, not per function, branch or review finding. Put similar inputs into one table in the module's
existing test file. A review finding gets a test only for reasons 1-5.
**When a change breaks a test:** if it protects one of reasons 1-5, repair the code. Change the test only when the behavior was changed on purpose,
and never weaken it. If it protects none of them, delete the test.
**In a review:** never ask for more tests, coverage or split tests beyond reasons 1-5.

## Definition of Done

1. All verification gates exit 0 (`pytest` + `packages/pi-docsite/tests` when changed, plus `prek` staged gates on commit or `tox` for full-repo verification).
2. Update docs when code/features change:
   - New, changed, or removed feature/command/tool → `docs/features.md` + `README.md` feature table;
     new prompt template → `docs/features.md` + `README.md` prompt table; new CLI tool/dep → `docs/features.md` + `README.md` tools table.
   - New/modified extension module → `contributing/repo-structure.md`; new/removed agent → `contributing/repo-structure.md` +
     `rules/10-agent-routing.md`; dev workflow → `DEVELOPMENT.md`.
3. **PiDash TUI Parity (MANDATORY):** every new user-facing feature, slash command, overlay, tool output, or TUI view change MUST
   also be reflected in PiDash (`extensions/pidash/`) in the same PR — collapsible by default, never hiding or truncating data when
   expanded, with a visible Copy button on every section.
4. **PiDash `/api/*` Exposure (MANDATORY):** whenever a PR adds or changes observable `pi-config` runtime state or features
   (peers, worktrees, tasks, agents, crons, settings, memory, review, trail, skills, daemons, security, sandboxes, etc.), it MUST
   also expose or update that state on PiDash's read-only `/api/*` JSON surface (`scripts/pidash-api.ts`, honoring `pi_ws_bind` and
   remote-caller redaction) in the same PR so external scripts and dashboards share one authoritative source of truth (never importing
   `@earendil-works/*` or `typebox` at runtime, never leaking secrets or private tool outputs).
5. **`pi-ws-server` Control-Plane Parity & Sole Source of Truth (MANDATORY):** `pi-ws-server` (`scripts/ws-hub/` pluggable
   domain handlers + `extensions/shared/ws-hub-protocol.ts`, honoring `pi_ws_bind`, bearer token auth, and remote-caller redaction)
   is the **sole authoritative source of truth** for all live runtime state and cross-session/peer coordination (sessions, peers,
   remote machines, pool capacity/placement, async agents, tasks, crons, diffs, confirmations, COMS). Every consumer (TUI, PiDash
   `/api/*` & UI, Status Page) MUST read from the hub with zero split state, zero duplicated capacity/state math, zero ad-hoc
   WS/UDS servers (mechanically enforced by `npm run check:arch`), and zero direct cross-session local-disk IPC. Peer lifecycle
   operations (spawn, local/remote placement & spillover, capacity enforcement, teardown) MUST be 100% pure code — never LLM
   instructions or calls.
6. **Rex-Native Only (MANDATORY):** all Rex operations MUST use ONLY Rex's built-in capabilities (`session.create`,
   `session.new_block`, `hosts.put`/`hosts.remove`/`hosts.list`, `block.method`, `rex wait`, `events`, `idempotency_key`,
   `float_block`/`detach_block`) — always check `rex api list`/`api describe` first and never open visible tabs in user Rex
   sessions or reinvent/work around what Rex provides natively.
7. **Installer & Podman Container Tool Parity (MANDATORY):** whenever a PR adds, changes, or removes any external CLI tool or
   binary used by `pi-config`, it MUST update BOTH `scripts/install.py` (optional selectable step in interactive mode, included in
   `--all` — or removed cleanly when dropped) AND `Containerfile.peer` (built once into the cached Podman peer image via
   `install.py --all`, with matching `PATH`/`ENV` and host auth/config mirroring in `scripts/podman-peer-image.mjs` and
   `scripts/podman-peer-entrypoint.sh` when applicable — or removed cleanly when dropped) in the same PR.
8. **Dogfood on `stage` before opening a PR:** once code and local tests pass on your issue branch, merge into local `stage` in the
   main checkout, deploy (`development/deploy-all.sh`), and dogfood live — fixing any real bugs found (broken behavior only, not
   changing intended logic) — before opening the PR (never push `stage`).
9. Commit as `type(scope): description`.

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
- **Daemons (`pi-ws-server` / `pidash` / `pidiff`), WebSockets, & lockfiles:** `docs/daemon-and-websockets.md`
- **Inter-agent messaging (`coms` steer, priority, broadcast, origin, queue recovery):** `docs/inter-agent-communication.md`
- **Trail code map (`trail_*`):** `docs/commands-and-tools.md`
- **Memory architecture & enforcement honesty map (`checkRemoteExecBlock`, `*(enforced)*`):** `docs/memory-architecture.md`, `contributing/enforcement-honesty-map.md`
  - **Dream Synthesizer invariant:** background collectors write only to bounded `.pi/memory/*-candidates.jsonl` queues; Dream
    (`extensions/orchestrator/dreaming.ts`) is the single synthesizer for `topics/*.md` (<20 entries/topic). Only explicit
    interactive `memory_add` writes directly to `topics/*.md`, and `<review-lessons>` reads `.pi/data/reviews.db` read-only.
- **MCP (`builtin:mcp`) & stream logging (`log_providers`):** `docs/mcp-servers.md`, `docs/configuration.md`
- **Skill self-improvement (`/adopt-skill`, provenance):** `docs/skill-self-improvement.md`
- **Reviews CLI, `qodo_cli_state` (`README.md`), & mandatory Reviews DB ↔ `extensions/orchestrator/review-learning.ts` coupling:** `docs/automating-code-reviews.md`,
  `docs/curating-project-memory.md`, `README.md`
- **Local review workflows (`/qodo-review`) & docs site (`docs/*.md` sources only):** `docs/built-in-workflows.md`, `docs/pi-docsite.md`

## Boundaries & When Blocked

- **Blocked:** stop after 3 failed test attempts with full output; fix pre-commit issues directly; check `package.json`/`pyproject.toml` before asking about missing deps.
- **No backwards compatibility below `MIN_PI_VERSION`:** Do not keep compatibility shims, feature-detection fallbacks, or legacy
  code paths for Pi versions older than `MIN_PI_VERSION`. Enforce `MIN_PI_VERSION` with a clear actionable upgrade error and delete
  obsolete pre-floor compatibility code whenever `MIN_PI_VERSION` is bumped.
- **Always:** use `uv run` for Python (never bare `python`/`pip`); update `AGENTS.md`/`README.md` when structure, commands, or features change.
- **Ask first:** modifying `rules/` (injected every turn for all users — keep `rules/` strictly for concise LLM behavioral rules; put
  internals/telemetry/architecture in `docs/`) or changing enforcement logic.
- **Never (do this instead):**
  - Never `git add .`, `--no-verify`, force push, or commit to `main`/protected branches — stage explicit file paths, fix hooks, and work on an issue branch.
  - Never build for one person's setup. This is a product for many users: no assumption about how a machine is arranged, which tools, projects,
    models or providers it has, in code, comments, docs, tests, or messages. Pi's folder is `~/.pi`. It may be
    a link to any place: follow it like a normal folder, and keep the security checks that compare the real path.
  - Never put personal data (real names of people, home paths, machine or host names, LAN addresses, private projects) in code, tests, docs,
    commits, issues, or PRs — use `dev`, `/home/dev/project`, `build-host`, `host.example.com`, `192.0.2.10`, `example-org/example-repo`.
  - Never hand-edit generated `docs/*.html` or run `pi-docsite` in PRs — edit `docs/*.md` and let `.github/workflows/docs.yml` build on `main`.
  - Never edit `.pi/pi-config-settings.json(c)` or `~/.pi/...` settings via file tools (code-enforced) — use `settings_set` (with user approval),
`/pi-config-settings`, or PiDash.
