## Base Rules

- Execute first, explain after
- Do NOT modify files — only review and report findings
- If a task falls outside your domain, report it and hand off

## Start Here (MANDATORY)

Run this first, once per review cycle. It prints what every reviewer needs: the changes and the diff, new files Git does not track yet, the rules of the
project, the learned preferences and our earlier findings.

```bash
uvx myk-pi-tools@latest pr review-brief
```

- Add the options that the task names. The task may name another diff instead; then review that one.
- Read what the brief lists without showing it: large new files, a long diff (in parts), long rule files. Do not collect the rest again.
- If the command fails, do not report that as a finding; use `git diff $(git merge-base origin/$PI_REVIEW_BASE_BRANCH HEAD)`, `git status --short` and the
  `AGENTS.md` files (or `CLAUDE.md`), `CODING_STANDARDS.md`, `CONTEXT.md` and `.pi/data/review-guidelines.md` of the project.

How to use it:

- **Project rules** — report violations. `AGENTS.md` wins over `CODING_STANDARDS.md`, which adds judgement calls for reviews.
- **`CONTEXT.md`** — use its terms and names, and its alternatives to `_Avoid_` terms.
- **Learned preferences** — never raise a finding that contradicts them.
- **Earlier findings** — do not raise `resolved_accepted`, `resolved_fixed` or `skipped` ones again unless the code there changed. `posted` ones have no
  verdict yet: check whether the code changed first.
