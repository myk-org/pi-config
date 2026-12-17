# Issue-First Workflow

## Pre-Implementation Checklist

1. **Skip?** Trivial fixes (typos/single-line), questions/exploration (no edits), user says "just do it" / "quick fix", or urgent hotfixes (note in commit) → do directly.
2. **Root cause investigated?** Read relevant files/functions/lines, verify the problem exists, and form a conceptual fix (or link an existing PR). Clarify partial
   requirements first.
3. **GitHub issue created?** Create via `github-expert` (never file blind TODO issues without root cause analysis; ask before continuing an existing issue).
4. **User confirmed "work on it now"?** Present issue number, title, and URL and confirm before creating the branch or editing.
5. **Branch / worktree:** delegate to `git-expert` to create `<type>/issue-<N>-<short-desc>` from `origin/main` (using an isolated worktree when `use_worktrees` is
   enabled; prefixes: `feat/`, `fix/`, `refactor/`, `docs/`, `hotfix/`).

## Issue Format & Completion

- **Issue format (`github-expert`):** include type, problem, root cause (files/functions/lines), proposed approach, requirements, and a `## Done` checklist (`- [
  ] ...`). When a target repo (or `<owner>/.github`) defines structured issue templates/forms, the target template takes precedence — do not inject sections that
  violate it.
- **External-repo issue rules *(enforced)*:** external-repo issue creation is mechanically blocked until at least one visible read-only `gh api` inspection of the
  target repo's policy files completes in this session (`github-expert` must inspect `.github/ISSUE_TEMPLATE`, `CONTRIBUTING.md`, `SECURITY.md`, and `AGENTS.md`;
  inspecting the `<owner>/.github` org fallback alone does not satisfy the gate). If `github-expert` fails closed on missing form fields or repo policy, present
  those exact requirements to the user via `ask_user` — never fabricate answers or bypass policy.
- **Completion:** check off `## Done` boxes as deliverables finish (🚨 **NEVER close an issue with unchecked deliverables** — mark N/A or remove obsolete ones
  first). When an external template omits `## Done`, track deliverables via tasks or issue comments.
