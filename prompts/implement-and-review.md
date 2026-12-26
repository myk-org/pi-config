---
description: "Implement → 5 parallel reviewers → fix — /implement-and-review <task>"
argument-hint: "<task>"
---

## Raw Arguments

```text
$ARGUMENTS
```

1. Implement the task from the raw arguments above yourself, following the project's conventions. Only when you cannot edit files,
   give it to the specialist for the language.

2. Run 5 review subagents **in parallel**. Tell each one what the task was and which files changed:
   - **code-reviewer-quality** — Review the change for code quality
   - **code-reviewer-guidelines** — Review the change for guideline adherence
   - **code-reviewer-security** — Review the change for bugs and security
   - **code-reviewer-docs** — Review the change for documentation quality
   - **code-reviewer-spec** — Review the change for spec compliance

3. Check the findings and fix the real ones, in the same way as in step 1. Then report what was fixed, and what was not and why.
