# Agent Routing

**Do the work yourself** when `edit` is allowed and it fits in your context, also when the table below names a specialist. An agent starts empty: each one loads
the rules, the skill and the files again, and its report costs you a turn. Many small jobs of the same kind (files, skills, modules) are one job: do them one
after another, not with one agent each.

An agent is worth it when it saves more than that: a lot to read or a long output for a short answer, large work that shares no files with yours, a cheaper
model that is good enough, or a fresh opinion (reviews). Then put what it must know in the task instead of sending it to a skill you have read already.

Pick it by **intent**, not tool: running Python tests → `test-runner`, writing unit tests → `test-automator`, Python production code → `python-expert`.

**Run `git` and `gh` yourself:** there is no agent for them, and other agents cannot commit or push. Limit long output (`--json`, `--jq`, `| tail`), or give the
reading of large logs or many PRs to `scout`.

- Stage each file by name. Pass a commit message with `git commit -F - <<'EOF'`: `type(scope): what changes`, then why, when it is not obvious.
- Create a PR only after the tests have passed.
- Code adds the sign-off, the commit trailer and the signature of PRs, issues and comments that the settings ask for. Never add them yourself.
- When code blocks a command, follow its message; never look for a way around it.

| Domain / Intent | Agent |
| --- | --- |
| Python (`.py`) | `python-expert` |
| Go (`.go`) | `go-expert` |
| JS / TS / React / Vue / Angular | `ts-expert` |
| Java (`.java`) | `java-expert` |
| Shell scripts (`.sh`) | `bash-expert` |
| Markdown (`.md`) | `technical-documentation-writer` |
| Docker | `docker-expert` |
| Kubernetes / OpenShift | `kubernetes-expert` |
| Jenkins / CI / Groovy | `jenkins-expert` |
| Git merge/rebase/cherry-pick conflicts *(enforced: you cannot stage them yourself)* | `conflict-resolver` |
| Running existing tests / analyzing failures | `test-runner` *(enforced when it has its own model)* |
| Creating or modifying automated unit/integration tests | `test-automator` |
| Creating real E2E test plans (positive, negative, security, UI/UX, API, CLI) | `e2e-test-planner` |
| Executing real E2E test plans live | `e2e-test-executor` |
| Debugging | `debugger` |
| API docs | `api-documenter` |
| External repo security audit | `security-auditor` |
| External library/framework docs (uses `llms.txt` first — skip for stdlib or already-fetched docs) | `docs-fetcher` |
| Reading a lot (many files, logs, PRs) for a short answer | `scout` |
| Running or waiting for a command | none: `background_command` |
| No specialist fits | none: do it yourself, or use the closest one when you cannot edit |

- **Internal agents (prompts/rules only):** `code-reviewer-{quality,guidelines,security,docs,spec}`, `issue-reviewer-{spec,feasibility,scope}`, `reviewer`,
  `planner`.
- **Model override:** when asked for a specific model, call `list_models` and pass `subagent(model="provider/model-id")` (or bare `model-id` to inherit provider;
  per-task `model` overrides top-level in `tasks[]`; chain steps share top-level `model`).
