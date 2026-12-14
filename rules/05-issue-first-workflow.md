# Issue-First Workflow

## Pre-Implementation Checklist (START HERE)

1. **Skip?** (see "When This Workflow Applies" below) → YES: do directly; NO: continue.
2. **Root cause investigated?** Read relevant source files/functions/lines, verify the problem exists, and have a conceptual fix (or link an existing fix PR instead of
   duplicating). Clarify misunderstandings first.
3. **GitHub issue created?** NO → create via `github-expert` (never create blind TODO issues without root cause analysis).
4. **On correct branch?** (`<type>/issue-<N>-<short-desc>` from `origin/main` via `git-expert`) → NO: wait for confirmation, then create branch.
5. **User confirmed "work on it now"?** Ask explicitly after presenting issue number, title, and URL before creating the branch or implementing.

## When This Workflow Applies

- **USE for:** new features, enhancements, bug fixes requiring code changes, refactoring, multi-file edits, tracked work.
- **SKIP for:** trivial fixes (typos/single-line), questions/exploration (no code edits), user says "just do it" / "quick fix", urgent hotfixes (note in commit message).
- **Edge cases:** partial requirements → ask clarifying questions first; issue exists → ask to continue it; multiple unrelated requests → separate issues.

## Branch & Issue Format

- **Branch workflow:** after user confirms, delegate to `git-expert`: `git fetch origin main` and `git checkout -b <type>/issue-<N>-<short-desc> origin/main` (`feat/`,
  `fix/`, `refactor/`, `docs/`).
- **Issue format (`github-expert`):** when the target repository defines no conflicting issue template or form, include type, problem description, root cause analysis
  (files, functions, lines, why), proposed approach, requirements, and a `## Done` checklist (`- [ ] Deliverable ...`). When a target repo (or its inherited
  `<owner>/.github` default) defines structured issue templates/forms, the target template takes precedence — do not inject unrequested sections that violate the form.
- **External-repo issue rules *(enforced)*:** before filing an issue against an external repository (`gh issue create`, `gh issue new`, or REST
  `gh api repos/<owner>/<repo>/issues` POST targeting a repo/host differing from `origin`, a `gh repo set-default` upstream remote, or with no local `origin`),
  `github-expert` must complete a visible read-only `GET` `gh api` inspection of that target repo's `.github/ISSUE_TEMPLATE`, `CONTRIBUTING.md`, `SECURITY.md`, and
  `AGENTS.md` (plus per-file-type `<owner>/.github` fallback when absent) in the current session — uninspected external issue creation is mechanically blocked. If
  `github-expert` fails closed and hands back missing required form fields, `blank_issues_enabled: false`, `contact_links` redirects, or AI-issue restrictions, the
  orchestrator must present those exact requirements to the user via `ask_user` rather than fabricating answers or bypassing the repo's policy.

## Tracking Progress & Completion

Check off deliverables as completed; each deliverable follows `rules/20-code-review-loop.md`. For issues with a `## Done` checklist, once all `## Done` boxes are checked
(mark N/A or remove obsolete ones first — 🚨 **NEVER close an issue with unchecked deliverables**) and reviews/tests pass, close with a summary comment; when an external
template omits `## Done`, track deliverables via tasks or issue comments instead.
