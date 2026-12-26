# Agent Reference

Pi ships 29 specialist agents in `agents/`. Each one is a markdown file with YAML frontmatter (`name`, `description`, `tools`) followed by a system prompt. This page lists every bundled agent, what its description says, and how the orchestrator decides which one to use.

An agent starts with an empty context and loads the rules and files again. So the orchestrator does the work itself when direct edits are allowed and the work fits in its context, and uses a specialist through the `subagent` tool when that saves more than it costs: a lot to read for a short answer, large separate work, a cheaper model that is good enough, or a fresh opinion such as a review. When direct edits are blocked, it always delegates them.

> **Note:** None of the bundled agents pin a `model` or `provider` in their frontmatter. Each one has a `tier`, and runs on the first model you list for that [tier](configuration.html#model-tiers). Without tier lists every agent runs on the session model. A model in the call or in `agent_overrides` wins.

| Tier | Agents |
|---|---|
| `free` | `docs-fetcher`, `test-runner` |
| `low` | `api-documenter`, `bash-expert`, `code-reviewer-docs`, `docker-expert`, `e2e-test-executor`, `issue-reviewer-scope`, `jenkins-expert`, `scout`, `technical-documentation-writer` |
| `high` | all other bundled agents |

## How routing works

Routing is defined in `rules/10-agent-routing.md`, not by the model guessing from agent names. Three layers:

1. **Domain-to-agent table.** File types and tools map to a named agent — `.py` → `python-expert`, `.go` → `go-expert`, JS/TS/React/Vue/Angular → `ts-expert`, `.java` → `java-expert`, `.sh` → `bash-expert`, `.md` → `technical-documentation-writer`, Docker → `docker-expert`, Kubernetes/OpenShift → `kubernetes-expert`, Jenkins/CI/Groovy → `jenkins-expert`, unresolved merge/rebase conflicts → `conflict-resolver`, external library docs → `docs-fetcher`, running or analyzing automated tests → `test-runner`, writing automated unit/integration tests → `test-automator`, creating real E2E test plans → `e2e-test-planner`, executing real E2E test plans live → `e2e-test-executor`, debugging → `debugger`, API docs → `api-documenter`, external-repo security audit → `security-auditor`.

2. **Intent overrides the tool.** The same file type routes differently by goal: running existing Python tests → `test-runner`; fixing Python production code after failures → `python-expert`; creating or changing Python unit/integration tests → `test-automator`; designing a real E2E test plan → `e2e-test-planner`; executing an E2E test plan live → `e2e-test-executor`; editing Python production files → `python-expert` even via `sed`/`awk`.

3. **No match.** There is no general-purpose agent. The orchestrator does the work itself, or gives it to the specialist that comes closest when direct edits are blocked. It uses `scout` to read a lot for a short answer, and `background_command` to run or wait for a command.

Two hard rules live in the same file:

- **Documentation is delegated, never fetched inline.** The orchestrator must not fetch external library or framework docs itself — it spawns `docs-fetcher`, which tries `llms.txt` first and extracts only the relevant sections. Skip it when the task is standard-library only, or when the docs were already fetched earlier in the conversation.
- **Model overrides are explicit.** When you ask for a specific model, the orchestrator calls `list_models` to discover valid `provider/model-id` pairs and passes `model` to `subagent`. An explicit `model` argument beats `agent_overrides`, tiers, agent frontmatter, and settings. In parallel task arrays, a per-task `model` wins over the top-level fallback; chain steps share the top-level `model`.

A few agents are deliberately **not** in the chat routing table. The five `code-reviewer-*` agents and `test-runner` are dispatched by the review loop in `rules/20-code-review-loop.md` — all six run in parallel after every code change, and the first review is never skipped. The three `issue-reviewer-*` agents are dispatched together by the `/issue-review` prompt template. Use chat routing rules, prompt templates, or slash commands deliberately; see [Managing Custom Agents](managing-custom-agents.html) for how the two styles differ.

## Language specialists

Full `read, write, edit, bash` — they implement, not just advise.

| Agent | Description | Tools |
| :--- | :--- | :--- |
| `python-expert` | Python code creation, modification, refactoring, and fixes. Specializes in idiomatic Python, async/await, testing, and modern Python development. | `read, write, edit, bash` |
| `go-expert` | Go code creation, modification, refactoring, and fixes. Specializes in goroutines, channels, modules, testing, and high-performance Go. | `read, write, edit, bash` |
| `ts-expert` | TypeScript, JavaScript, and frontend framework development (React/Vue/Angular/CSS). UI design, component creation, and modern web technologies. | `read, write, edit, bash` |
| `java-expert` | Java code creation, modification, refactoring, and fixes. Specializes in Spring Boot, Maven, Gradle, JUnit testing, and enterprise applications. | `read, write, edit, bash` |
| `bash-expert` | Bash and shell scripting creation, modification, refactoring, and fixes. Specializes in Bash, Zsh, POSIX shell, automation scripts, and system administration. | `read, write, edit, bash` |

## Infrastructure and CI

| Agent | Description | Tools |
| :--- | :--- | :--- |
| `docker-expert` | Docker and container-related tasks including Dockerfile creation, container orchestration, image optimization, and containerization workflows. | `read, write, edit, bash` |
| `kubernetes-expert` | Kubernetes-related tasks including cluster management, workload deployment, service mesh, and cloud-native orchestration. Specializes in K8s, OpenShift, Helm, and GitOps. | `read, write, edit, bash` |
| `jenkins-expert` | Jenkins-related code including CI/CD pipelines, Jenkinsfiles, Groovy scripts, and build automation. | `read, write, edit, bash` |

## Version control and forges

There is no agent for `git` or `gh`: the orchestrator runs these commands itself, because an agent for one short command costs more than the command. No other agent can commit or push. Code applies your Git settings to every command: the sign-off (`dco`), `commit_trailer`, `comment_signature`, protected branches, worktrees and the review loop.

Conflicts are the one Git task that needs an agent. When a merge, rebase, or cherry-pick leaves unmerged paths, the orchestrator is blocked from writing a resolution (`git add`, `git restore`, `git rm`, `git update-index`, `git reset`, `git checkout --ours/--theirs`, and the `--continue`/`--skip`/`--quit` flags of `merge|rebase|cherry-pick|revert|am`) and hands off to `conflict-resolver`. Reads such as `git status` and `git diff`, and the `--abort` flags, stay allowed.

| Agent | Description | Tools |
| :--- | :--- | :--- |
| `conflict-resolver` | Resolve git merge, rebase, and cherry-pick conflicts by reading commit intent on both sides. Stages the result; the caller commits or continues. | `read, bash, edit, write` |

`conflict-resolver` writes, because resolving a conflict means editing the conflicted files.

## Testing

Testing is split across four non-overlapping specialists so each phase can run on its own model via `agent_overrides`. `test-runner` runs existing automated suites and analyzes failures (analysis-only; a completed `test-runner` or `test-automator` subagent does not prove the test command passed — the exit status does). `test-automator` writes automated unit and integration test code. `e2e-test-planner` designs real E2E test plans as executable Markdown checklists without running tests or editing code, and `e2e-test-executor` runs those plans live against the real running system and records observed evidence.

| Agent | Description | Tools |
| :--- | :--- | :--- |
| `test-runner` | Run tests and analyze failures. Returns detailed failure analysis without making fixes. | `bash, read` |
| `test-automator` | Create automated unit and integration test suites, fixtures, mocking strategies, and CI test pipelines. For E2E test planning use e2e-test-planner; for live E2E plan execution use e2e-test-executor. | `read, write, edit, bash` |
| `e2e-test-planner` | Designs comprehensive real E2E test plans from code changes, issues, or PRs and saves them as executable Markdown checklists without editing production code or running tests. | `read, write, bash` |
| `e2e-test-executor` | Executes Markdown E2E test plans live against the real running system, records pass/fail evidence in the plan file, cleans up fixtures, and reports results without editing production code. | `read, write, edit, bash` |

## Documentation

| Agent | Description | Tools |
| :--- | :--- | :--- |
| `api-documenter` | Create OpenAPI/Swagger specs, generate SDKs, and write developer documentation. Handles versioning, examples, and interactive docs. | `read, write, edit, bash` |
| `docs-fetcher` | Fetches current documentation for external libraries and frameworks. Prioritizes llms.txt when available, falls back to web parsing. | `read, bash` |
| `technical-documentation-writer` | Comprehensive, user-focused technical documentation for projects, features, or systems. | `read, write, edit, bash` |

`docs-fetcher` is the mandatory delegate for external docs. The other two write docs into your project.

## Security

| Agent | Description | Tools |
| :--- | :--- | :--- |
| `security-auditor` | Audits external repositories for security risks before adoption — checks for malicious code, data exfiltration, supply chain risks, and trust signals. | `read, bash` |

Scoped to third-party repositories you are considering adopting, not to auditing your own code — that is `code-reviewer-security`'s job.

## Code review

The five `code-reviewer-*` agents are dispatched by the review loop, not by chat routing. After any code change, all five plus `test-runner` run in parallel as async subagents, and the loop repeats until the state is clean (capped by `review_loop_max_cycles`). Every round records **what** it reviews — `PR #1054 @ 75098f6`, `commit cfb1222 (local)`, `issue #42`, or `plan docs/x.md` — and the cycle counter resets when that subject changes, so the status line and the cap always refer to one loop rather than to a running total of the worktree. `reviewer` is the general-purpose single-agent review.

| Agent | Description | Tools |
| :--- | :--- | :--- |
| `code-reviewer-quality` | Code review focused on general code quality and maintainability. Reviews for clean code, proper abstractions, DRY, and readability. | `read, bash` |
| `code-reviewer-guidelines` | Code review focused on project guidelines and style adherence. Reviews for AGENTS.md compliance, naming conventions, and project patterns. | `read, bash` |
| `code-reviewer-security` | Code review focused on bugs, logic errors, and security vulnerabilities. Reviews for correctness, edge cases, and potential exploits. | `read, bash` |
| `code-reviewer-docs` | Code review focused on documentation — missing, wrong or stale docs, and files that contradict each other. | `read, bash` |
| `code-reviewer-spec` | Code review focused on alignment between code changes, PR description, and issue deliverables. | `read, bash` |
| `reviewer` | General code review agent. Reviews code changes for quality, correctness, and style. | `read, bash` |

All six reviewers are read-only. The five `code-reviewer-*` agents start with `uvx myk-pi-tools@latest pr review-brief`: one command that prints the diff since the branch left its base (with uncommitted changes), new files Git does not track yet, the project rules that apply to the changed files, learned preferences and our earlier findings. `code-reviewer-spec` adds `--spec` for the text of the PR and its issues. Spec findings are never deduplicated against non-spec findings.

## Issue review

Spawned together by `/issue-review`, all read-only, all returning JSON findings that the template merges and deduplicates.

| Agent | Description | Tools |
| :--- | :--- | :--- |
| `issue-reviewer-spec` | Issue review focused on spec completeness — problem statement, Done checklist, acceptance criteria, reproducibility, labels. | `read, bash` |
| `issue-reviewer-feasibility` | Issue review focused on codebase feasibility — verifying referenced files/functions exist, approach viability, and identifying blockers. | `read, bash` |
| `issue-reviewer-scope` | Issue review focused on scope hygiene — single concern, no scope creep, duplicate detection against open issues. | `read, bash` |

## Orchestration and general work

`scout` → `planner` is the chain behind `/implement` and `/scout-and-plan`. With `/implement` the orchestrator then writes the code itself.

Cron jobs and dreaming run on `background-job`. It is internal (`internal: true` in its frontmatter): the `subagent` tool neither lists nor starts it. `agent_overrides` can set its model.

| Agent | Description | Tools |
| :--- | :--- | :--- |
| `scout` | Fast codebase reconnaissance. Finds relevant files, functions, and dependencies for a given task. | `read, bash` |
| `planner` | Creates detailed implementation plans from codebase context. Does not write code. | `read, bash` |
| `debugger` | Debugging specialist for errors, test failures, and unexpected behavior. Diagnoses only — does not modify files. | `read, bash` |

None of them can write files.

## Tool access at a glance

- **Full access** (`read, write, edit, bash`) — 13 agents: the five language specialists, `docker-expert`, `kubernetes-expert`, `jenkins-expert`, `api-documenter`, `technical-documentation-writer`, `test-automator`, `e2e-test-executor`, `conflict-resolver`.
- **Plan-writing** (`read, write, bash`) — 1 agent: `e2e-test-planner` (writes only the Markdown E2E test plan; never edits production or test code).
- **Read-only** (`read, bash`) — the other 15: every reviewer, every issue reviewer, `test-runner`, `debugger`, `planner`, `scout`, `docs-fetcher`, `security-auditor`.

Restricting `tools:` is the first lever when a bundled specialist has more authority than you want; see [Managing Custom Agents](managing-custom-agents.html).

## Related Pages

- [Managing Custom Agents](managing-custom-agents.html)
- [Built-in Workflow Commands](built-in-workflows.html)
- [Automating Code Reviews](automating-code-reviews.html)
- [Running Background Agents and Scheduled Tasks](async-agents-and-cron.html)
- [Inter-Agent Communication](inter-agent-communication.html)
- [Configuration & Settings](configuration.html)
