---
description: Query the reviews database for analytics and insights
argument-hint: "<query>"
---

## Raw Arguments

```text
$ARGUMENTS
```

# Review Database Query

Answer the question from the review database (`<project-root>/.pi/data/reviews.db`, read-only). Run the command that fits, and show the result clearly.
Every command is `uvx myk-pi-tools@latest db …`:

| Question | Command |
| --- | --- |
| How many findings were fixed, per source | `stats --by-source` |
| … per reviewer | `stats --by-reviewer` |
| Suggestions that come again and are declined | `patterns --min 2` |
| Declined comments of a repository | `dismissed --owner <owner> --repo <repo>` |
| Was a comment like this declined before | `echo '{"path": "src/main.py", "body": "Add error handling"}' \| … db find-similar --owner <owner> --repo <repo>` |
| Anything else | `query "SELECT …"` (only `SELECT` and `WITH`) |

Tables:

- `reviews`: `id`, `pr_number`, `owner`, `repo`, `commit_sha`, `created_at`
- `comments`: `id`, `review_id` (→ `reviews.id`), `source` (human/qodo/coderabbit), `thread_id`, `node_id`, `comment_id`, `author`, `path`, `line`, `body`,
  `priority` (HIGH/MEDIUM/LOW), `status` (pending/addressed/skipped/not_addressed/failed), `reply`, `skip_reason`, `posted_at`, `resolved_at`, `type`, `title`

Times are ISO 8601.
