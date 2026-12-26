# Agent Routing

Route by **intent**, not tool (e.g. running Python tests → `test-runner`, writing unit tests → `test-automator`, editing Python prod code even via shell →
`python-expert`).

**Make small changes yourself** when `edit` is allowed and you already know the code: an agent has to read it all again. Delegate large or separate work, and
work with a lot of output that you do not need to see.

**Run `git` and `gh` yourself:** there is no agent for them, and other agents cannot commit or push. Limit long output (`--json`, `--jq`, `| tail`), or give the
reading of large logs or many PRs to `worker`.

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
| Fallback (no specialist) | `worker` |

- **Internal agents (prompts/rules only):** `code-reviewer-{quality,guidelines,security,docs,spec}`, `issue-reviewer-{spec,feasibility,scope}`, `reviewer`,
  `planner`, `scout`.
- **Model override:** when asked for a specific model, call `list_models` and pass `subagent(model="provider/model-id")` (or bare `model-id` to inherit provider;
  per-task `model` overrides top-level in `tasks[]`; chain steps share top-level `model`).
