# Agent Routing

## Routing Table

| Domain/Tool | Agent |
| --- | --- |
| Python (.py) | `python-expert` |
| Go (.go) | `go-expert` |
| Frontend (JS/TS/React/Vue/Angular) | `ts-expert` |
| Java (.java) | `java-expert` |
| Shell scripts (.sh) | `bash-expert` |
| Markdown (.md) | `technical-documentation-writer` |
| Docker | `docker-expert` |
| Kubernetes/OpenShift | `kubernetes-expert` |
| Jenkins/CI/Groovy | `jenkins-expert` |
| Git operations (local) | `git-expert` *(enforced for mutating commands via `enforce_agent_routing`)* |
| Git merge/rebase/cherry-pick conflicts | `conflict-resolver` (`git-expert` is blocked from resolving them) *(enforced)* |
| GitHub (PRs, issues, releases, workflows) | `github-expert` *(enforced for `gh` CLI via `enforce_agent_routing`)* |
| Running existing tests / analyzing failures | `test-runner` *(enforced for test runners via `enforce_agent_routing`)* |
| Creating or modifying automated unit/integration tests | `test-automator` |
| Creating real E2E test plans (positive, negative, security, UI/UX, API, CLI) | `e2e-test-planner` |
| Executing real E2E test plans live | `e2e-test-executor` |
| Debugging | `debugger` |
| API docs | `api-documenter` |
| External repo security audit | `security-auditor` |
| External library/framework docs (React, FastAPI, Django, etc.) | `docs-fetcher` |

## Routing by Intent, Not Tool

Route by intent, not just tool:

- Running tests / analyzing failures (incl. Python) → `test-runner`; changing Python unit/integration tests →
  `test-automator`; editing Python production code (even via sed/awk) → `python-expert`.
- Testing boundary (zero overlap): running existing automated test suites or analyzing failures → `test-runner`; creating or modifying automated unit/integration test
  code (`pytest`, `node:test`, `vitest`, fixtures, CI test setup) → `test-automator`; designing real E2E test plans as executable Markdown checklists (no execution, no
  code edits) → `e2e-test-planner`; executing an E2E test plan live against the real running system → `e2e-test-executor`.
- Creating a PR → `github-expert` (not `git-expert`).
- Unmerged paths from merge/rebase/cherry-pick → `conflict-resolver` (`git-expert` is mechanically blocked).
- **Mechanical delegation gate (`enforce_agent_routing`) *(enforced)*:** controlled by `enforce_agent_routing` (`"overrides"` default, `"all"`, or `"off"`;
  env `PI_ENFORCE_AGENT_ROUTING`). Under `"overrides"`, direct top-level orchestrator `bash` invocations of `test-runner` (`pytest`, `tox`, `prek`, `pre-commit`,
  `npm test`, `npm run test`, `npx tsx --test`, `node --test`, `vitest`, `jest`, `go test`, `cargo test`, `mvn test`, `gradle test`), `github-expert` (`gh ...`),
  and mutating `git-expert` subcommands (`commit`, `push`, `pull`, `fetch`, `checkout`, `switch`, `branch` mutations, `merge`, `rebase`, `worktree` mutations,
  `add`, `reset`, `cherry-pick`, `rm`, `restore`, `revert`, `update-index`, `mv`, `am`, `clean`, `tag` mutations, `stash` mutations) are blocked whenever that
  specialist has a non-null `agent_overrides` entry or `agent_model` is set (under `"all"`, always blocked for top-level orchestrator). Read-only `git` commands
  (`status`, `diff`, `log`, `rev-parse`, `show`, `ls-files`, `branch --show-current`/`-a`/`-l`/`--list`, `worktree list`, `tag -l`/`--list`, `stash list`/`show`),
  subagents (`PI_SUBAGENT_CHILD=1`), `myk-pi-tools`, `statuspage.py`, `development/deploy-*.sh`, `.dev/deploy-*.sh`, and `enforcement_allowed_commands` entries remain allowed.
- **External library/framework docs (MANDATORY):** never fetch directly — delegate to `docs-fetcher` (uses `llms.txt` first). Skip for stdlib-only or docs already fetched
  in this conversation.

## Internal Agents & Fallback

- **Dispatched by rules/prompts only:** `code-reviewer-{quality,guidelines,security,docs,spec}` (`rules/20-code-review-loop.md`),
  `issue-reviewer-{spec,feasibility,scope}` (`prompts/issue-review.md`), `reviewer` (prompt templates). Excluded from opt-in semantic specialist routing
  (`extensions/orchestrator/agent-router.ts`).
- **Opt-in semantic routing telemetry (`decision_model_enabled`):** when enabled, `classifySpecialistAgent` classifies intent across discovered specialist agents
  (excluding internal reviewers) and `subagent` records non-blocking routing telemetry/hints with `[decision-model: <provider>/<model>]` attribution without ever
  overriding an explicitly chosen agent or model (returns `null` cleanly when disabled or on error).
- **Fallback:** no specialist? → `worker` agent.

## Model Override

When asked to run an agent with a specific model: call `list_models` to discover `provider/model-id` pairs, then pass `subagent(model="provider/model-id")` (or bare
`model-id` to inherit provider). In `tasks` arrays, per-task `model` overrides top-level fallback; chain steps share the top-level `model`. Explicit `model` overrides
`agent_overrides`, frontmatter, and settings.
