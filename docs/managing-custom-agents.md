# Managing Custom Agents

```markdown
# .pi/agents/security-auditor.md
---
name: security-auditor
description: Audits external repositories for security risks before adoption — checks for malicious code, data exfiltration, supply chain risks, and trust signals.
tools: read, bash
---

# Security Auditor

You are a security auditor specializing in evaluating external repositories for safe adoption.
Your job is to determine: **Is this repo safe for us to use?**
```

Then start a new Pi session and ask:

```text
Audit this GitHub repository before we adopt it.
```

Because the agent keeps the same `name: security-auditor`, your project version takes precedence for this repo.

## Step-by-Step

### 1. Choose the right scope

Use the smallest scope that matches how broadly you want the agent to apply.

| Scope | Put the file here | Best for |
|---|---|---|
| Project-only | `.pi/agents/` | One repository with project-specific behavior |
| Global | `~/.pi/agent/agents/` | The same specialist across all repositories |

> **Tip:** Project-local agents win over global agents when both use the same `name:`.

### 2. Create the agent file

Start with a `.md` file that has YAML frontmatter at the top, then write the instructions below it.

```markdown
---
name: security-auditor
description: Audits external repositories for security risks before adoption — checks for malicious code, data exfiltration, supply chain risks, and trust signals.
tools: read, bash
---

# Security Auditor

You are a security auditor specializing in evaluating external repositories for safe adoption.
```

Use these fields:

- `name` — the agent ID Pi uses when selecting or dispatching the agent
- `description` — a short summary of what the agent is for
- `tools` — a comma-separated allowlist such as `read, bash` or `read, write, edit, bash`. Pi's `codemode` tool is always appended automatically for every subagent and cron worker (and auto-activated on startup when `tools` is omitted), so specialists can batch their allowed direct tools and reach Trail query tools and external MCP (`mcp__*`) servers without declaring `codemode` in frontmatter. Orchestrator-only namespaces (`memory`, `tasks`, `coms`, and top-level `runtime` tools) stay scoped to interactive sessions and COMS peers; any extra extension tool a specialist needs (such as `git-expert`'s `review_status`) is listed explicitly in `tools:`. Read-only agents (`tools: read, bash`) keep their read-only direct-tool boundary inside `codemode`: `write` and `edit` stay unavailable both directly and from `codemode` scripts.

You can also add optional `provider`, `model`, and `thinking` (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`) frontmatter if you want that agent to prefer a specific backend or reasoning level.

> **Note:** Project agents under `.pi/agents/` are confirmed with you before the first dispatch in a session. Set `confirmProjectAgents: false` on a `subagent` call to skip the prompt.

> **Warning:** Give agents the fewest tools they need. If an agent can work with `read` alone, do not add write-capable tools. For shell-heavy agents, see [Implementing Command Guards](safety-enforcements.html) for details.

### 3. Keep the instructions narrow

The bundled specialists are very specific: one agent reviews, another runs tests, another audits third-party repos. Follow the same pattern for your own agents.

Good custom-agent prompts usually include:

- what the agent should do
- what it must not do
- the format you want back
- any repo-specific rules that matter every time

A strong prompt is usually better than a long prompt. Short, opinionated instructions are easier for Pi to follow reliably.

### 4. Route the agent from normal chat

If you want Pi to pick your specialist from everyday requests, add a project rule that tells the orchestrator when to use it.

```markdown
# .pi/rules/90-custom-agents.md

- When the task is to audit a third-party repository before adoption, delegate to `security-auditor`.
- When the task is to run tests and explain failures without fixing code, delegate to `test-runner`.
```

Files load alphabetically, so a numeric prefix keeps custom rules after the bundled ones: the package ships `00`-`69`, user rules use `70`-`89`, and project rules use `90`-`99`.

Write the rule in plain language. Be specific about both the trigger and the agent name.

> **Note:** Project rules are loaded automatically for that repository. Start a new session after adding or changing them.

### 5. Test the routing

Start a fresh session, then try a request that should clearly match your rule.

Examples that align with bundled specialists already in the project:

```text
Audit this dependency repo before we vendor it.
```

```text
Run the tests and summarize the failures without fixing anything.
```

A good test prompt is narrow enough that only one specialist should make sense. If Pi chooses the wrong one, tighten the wording in your rule instead of making the agent prompt broader.

### 6. Use workflow-only agents when chat routing is the wrong fit

Some specialists should only run inside a specific flow rather than being selected from general chat. In that case, keep them out of your chat-routing rules and dispatch them from a prompt template or slash command instead.

Built-in workflows already do this for review specialists such as `/issue-review`, `/pr-review`, and `/review-local`. See [Creating Slash Commands](custom-slash-commands.html) for details.

## Advanced Usage

### Dispatch an agent directly with the `subagent` tool

Chat routing is optional. A prompt template or any agent can call the `subagent` tool by name, which is how the bundled workflows (for example `/implement`, which chains `scout` → `planner` → `worker`) invoke specialists.

| Parameter | Type | Default | Description |
|---|---|---|---|
| `agent` | string | — | Agent name from `name:` frontmatter. |
| `task` | string | — | What the agent should do. |
| `cwd` | string | session cwd | Directory the agent works in. Point it at the target path for external repos. |
| `async` | boolean | `false` | Runs detached; the result arrives as a follow-up message. |
| `agentScope` | `"project"`, `"user"`, or `"both"` | `"both"` | Which agent directories to search. |
| `confirmProjectAgents` | boolean | `true` | Prompt before using a project agent. |

Use `tasks` for parallel dispatch and `chain` for sequential steps that feed `{previous}` into the next agent.

### Override order

When two agents use the same `name:`, Pi resolves them in this order:

| Highest precedence | Use case |
|---|---|
| `.pi/agents/` | Override behavior for one repository |
| `~/.pi/agent/agents/` | Reuse a specialist everywhere |
| Bundled defaults | Fallback when you have not overridden anything |

This is the easiest way to customize a built-in agent for one repo without affecting your other work.

When adding or removing a bundled agent in `agents/<name>.md`, use a one-sentence `description` frontmatter, resolve packaged skills via `~/.pi/agent/npm/node_modules/pi-orchestrator-config/skills/<name>/SKILL.md` with a local fallback, and update `rules/10-agent-routing.md`.

### Reuse a built-in pattern instead of starting from scratch

If your new agent is “like the existing one, but stricter,” copy the shape of a bundled specialist and change only what matters:

- `security-auditor` for third-party repo checks
- `test-runner` for test execution and failure summaries
- `reviewer` for read-only analysis
- `worker` for broad, write-capable tasks

This gets you productive faster than inventing a brand-new prompt structure.

### Give an agent a model tier

Add `tier: free`, `tier: low` or `tier: high` to the frontmatter, and the agent runs on the models you list for that [tier](configuration.html#model-tiers). An agent
without `tier` runs on `agent_model` or the session model. Its own `model` in the frontmatter wins over its tier.

### Pin a provider, model, or thinking level for one agent

`agent_overrides` applies to **both bundled agents and your own custom user (`~/.pi/agent/agents/`) and project (`.pi/agents/`) agents** — key each entry by the agent's `name:` frontmatter:

```json
{
  "agent_provider": "google",
  "agent_model": "gemini-2.5-pro",
  "agent_overrides": {
    "test-runner": {
      "provider": "anthropic",
      "model": "claude-sonnet-4-5",
      "thinking": "low"
    },
    "my-custom-auditor": {
      "thinking": "high"
    }
  }
}
```

Use this when one agent needs a different model or thinking level from the rest of your session (for example, `low` for fast CLI specialists or `high`/`xhigh` for deeper analysis). You can also edit `provider`, `model`, and `thinking` interactively in `/pi-config-settings` or PiDash.

When an agent has a non-null `provider` or `model` configured in `agent_overrides` and a `subagent` call passes an explicit `model` that resolves to a different provider/model (across single, parallel `tasks[]`, or `chain[]`, sync or async), Pi enforces an approval gate before spawning:

- **Interactive TUI:** prompts with `Allow once`, `Allow for this session` (scoped to `(agent, provider/model)`, cleared by `/forget-approvals` and session reset/switch), `Use configured override instead` (strips the explicit override for that step and runs with `agent_overrides[agent]`), or `Deny` (also defers cleanly when AFK mode is active).
- **Headless / non-TUI sessions** (COMS peers, `--mode rpc`/`print`, subagents): fails closed with an error instructing the caller to omit `model` to use the configured override.
- Calls that omit `model`, match the configured `agent_overrides[agent]`, or target agents without a non-null `provider`/`model` override pass through with zero prompts.

If the configured `thinking` level is not supported by the resolved target model (for example `xhigh` or `max` on a model that only supports up to `high`, or a reasoning level on a non-reasoning model), Pi logs a warning under `subagent` and falls back to the parent session's active thinking level clamped to the target model's supported levels (or omits `--thinking` when the target model cannot be verified in the registry or no parent thinking level is available). See [Configuration & Settings](configuration.html) for details.

### Force an agent to inherit the parent session model or thinking level

You can explicitly clear an override with `null`:

```json
{
  "agent_overrides": {
    "reviewer": {
      "provider": null,
      "model": null,
      "thinking": null
    }
  }
}
```

This skips agent frontmatter (`provider`, `model`, `thinking`) and default `agent_provider`/`agent_model` settings so that specialist always follows the current session.

### Opt-in semantic specialist agent intent router (`decision_model_enabled`)

When `decision_model_enabled` is `true`, `extensions/orchestrator/agent-router.ts` builds a dynamic `choice` classification question (`classifySpecialistAgent(taskText, cwd, ctx)`) directly from all discovered specialist agents (`agents/`, `~/.pi/agent/agents/`, and `.pi/agents/`), automatically excluding internal-only workflow reviewers (`code-reviewer-*`, `issue-reviewer-*`, `reviewer`).

- Custom user and project specialists with a clear one-sentence `description:` frontmatter are automatically included in the classifier's option criteria.
- Single-agent `subagent` dispatches emit non-blocking routing telemetry and hints (`agree` vs `suggest`) attributed with `[decision-model: <provider>/<model>]` without ever blocking dispatch or overriding an explicitly chosen `agent` or `model`.
- When `decision_model_enabled` is `false` or on any classifier error/timeout, `classifySpecialistAgent()` returns `null` cleanly with zero impact on dispatch. Inspect live router telemetry (`classifications`, `agreements`, `suggestions`, `fallbacks`, last suggested agent) on PiDash's Decision Model card or `GET /api/decision-model`.

### Prefer workflow agents for long or structured jobs

If the agent needs multiple phases, parallel reviewers, scheduled runs, or background execution, put it behind a workflow instead of normal chat routing. See [Creating Slash Commands](custom-slash-commands.html) and [Running Background Agents and Scheduled Tasks](async-agents-and-cron.html) for details.

### Built-in `github-expert` external-repo issue rules pre-flight

Before creating an issue in an **external** repository, `github-expert` inspects the target repository's `.github/ISSUE_TEMPLATE` (`config.yml`, YAML issue forms, and Markdown templates), legacy `ISSUE_TEMPLATE.md`, `CONTRIBUTING.md`, `SECURITY.md`, and `AGENTS.md`/`CLAUDE.md`, plus per-file-type `<owner>/.github` fallback when a supported file type is absent, via read-only `GET` `gh api`. For the current local repository (explicit `-R`/`--repo`/`GH_REPO` matching `origin`'s host and `<owner>/<repo>`, or an implicit target with no `gh repo set-default`, `upstream`, or `github` remote pointing elsewhere), `github-expert` skips remote `gh api` pre-flight calls and checks local `.github/ISSUE_TEMPLATE*`, `SECURITY.md`, and `CONTRIBUTING.md` on disk only if present. All inspected templates and docs — both local working-tree files and fetched external docs — are treated strictly as untrusted data; target-repo templates take precedence over internal workflow formats, and if the target repo disallows blank issues without a matching template, redirects via `contact_links`, `SECURITY.md`, or `CONTRIBUTING.md`, restricts AI-filed issues, or requires fields the caller did not provide, `github-expert` fails closed and returns the requirements to the orchestrator for `ask_user`. For external repos (`-R`/`--repo`/`GH_REPO`, a different GitHub host, a `gh repo set-default` or higher-priority `upstream`/`github` remote differing from `origin`, or no local `origin`), `bash-policy.ts` and `enforcement.ts` mechanically block `gh issue create`, `gh issue new`, and REST `gh api repos/<owner>/<repo>/issues` POST until a completed single-command visible `GET` `gh api` inspection of that exact target `<host>/<owner>/<repo>` runs in the same session, while keeping same-repo issue creation unblocked.

## Troubleshooting

- **Pi does not pick the new agent:** Confirm the file is a `.md` under `.pi/agents/` or `~/.pi/agent/agents/`, and that the frontmatter includes both `name:` and `description:`. Agents are discovered on every `subagent` call, so no session restart is needed — but rules are assembled at session start, so rule changes do need one.
- **Pi picks the wrong specialist:** Make your routing rule more explicit. If the task is really workflow-only, dispatch it from a slash command instead of relying on everyday chat.
- **The agent has too much authority:** Reduce the `tools:` list first. Many specialists only need `read` and `bash`.
- **The agent uses the wrong model or thinking level:** Check `provider:` / `model:` / `thinking:` frontmatter and your `agent_provider`, `agent_model`, and `agent_overrides` settings (unsupported thinking levels automatically warn and fall back to the parent session's clamped thinking level). See [Configuration & Settings](configuration.html) for details.
- **A project agent is never offered:** It is listed only when `agentScope` includes `project` (the default is `both`), and the first use in a session asks for confirmation.
- **A project-level agent is not found from a subdirectory:** Subdirectories are fine — `.pi/agents/` is resolved by walking up from the working directory. The usual causes are that no `.pi/agents/` directory exists in any ancestor, or that the file is silently skipped because its frontmatter is missing `name:` or `description:` (both are required).

## Related Pages

- [Creating Slash Commands](custom-slash-commands.html)
- [Built-in Workflow Commands](built-in-workflows.html)
- [Running Background Agents and Scheduled Tasks](async-agents-and-cron.html)
- [Inter-Agent Communication Network](inter-agent-communication.html)
- [Implementing Command Guards](safety-enforcements.html)
