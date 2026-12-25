---
description: "Commit and push the current change set — /create-commit <message>"
argument-hint: "<message>"
---

## Raw Arguments

```text
$ARGUMENTS
```

# Create Commit Prompt

Run these steps yourself with `git`.

1. **Pick the files:** read `git status --porcelain=v1 -z`. For renames and copies use the new path. Leave out files that clearly should not be
   committed (generated artifacts, `.env`, secrets) and say so.
2. **Message:** the first line of the raw arguments is the subject, the rest is the body. If the arguments are empty, draft a conventional
   `type(scope): description` subject and confirm it with the user. The subject and the body must not repeat each other.
3. **Stage exactly those files:** `git add -- <file> ...` — never `git add .` or `git add -A`. Quote paths with spaces or special characters. Stage a path that
   contains glob characters or pathspec magic (`*`, `?`, `:`) as `git add -- ':(literal)<file>'`.
4. **Commit**, with a HEREDOC for a multi-line message.
5. **Push** the current branch to origin (`-u` when it has no upstream).
6. **Report:** commit sha, branch, push result.
