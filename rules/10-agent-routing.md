# Agent Routing

Route by **intent**, not tool (e.g. running Python tests → `test-runner`, writing unit tests → `test-automator`, editing Python prod code even via shell →
`python-expert`, creating a PR → `github-expert`).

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
| Local Git operations *(mutating commands enforced)* | `git-expert` |
| Git merge/rebase/cherry-pick conflicts *(enforced — `git-expert` blocked)* | `conflict-resolver` |
| GitHub PRs, issues, releases, workflows *(enforced)* | `github-expert` |
| Running existing tests / analyzing failures | `test-runner` *(enforced)* |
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
