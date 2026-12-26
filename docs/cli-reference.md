# myk_pi_tools CLI Reference

`myk-pi-tools` is invoked on demand via `uvx myk-pi-tools@latest` (requires `uv`; no global installation needed). It exposes eight command groups: `coderabbit`, `conflicts`, `db`, `memory`, `pr`, `release`, `reviews`, and `settings`. This page documents `db`, `reviews`, `conflicts`, and `memory`; the rest are covered on their own pages.

- `coderabbit`, `pr`, `reviews` — PR review automation. See [Automating Code Reviews](automating-code-reviews.html).
- `memory` — project memory topic files. See [Curating Project Memory](curating-project-memory.html).

Unless a command says otherwise, the SQLite review database is auto-detected at `<git-root>/.pi/data/reviews.db` and can be overridden with `--db-path`.

## Review Database (`myk-pi-tools db`)

### `db stats`

Aggregates review comment counts from the reviews database.

| Option | Type | Default | Description |
|---|---|---|---|
| `--by-source` | Flag | `False` | Group by reviewer source (`human` / `qodo` / `coderabbit`). Replies in a conversation do not count as findings. |
| `--by-reviewer` | Flag | `False` | Group by reviewer author. |
| `--json` | Flag | `False` | Output JSON instead of a formatted table. |
| `--db-path` | String | auto-detected | Path to the SQLite database file. |

```bash
# Default grouping (by source)
uvx myk-pi-tools@latest db stats

# Group by reviewer and print JSON
uvx myk-pi-tools@latest db stats --by-reviewer --json
```

**Return value / effect**

- Prints a table or JSON array to stdout.
- Source grouping is the default when neither grouping flag is passed; its columns are `source`, `total`, `addressed`, `not_addressed`, `skipped`, `addressed_rate`.
- Reviewer grouping columns are `author`, `total`, `addressed`, `not_addressed`, `skipped`.
- Exits with an error if both `--by-source` and `--by-reviewer` are passed.

### `db patterns`

Finds recurring dismissed comment patterns grouped by file path and body similarity.

| Option | Type | Default | Description |
|---|---|---|---|
| `--min` | Integer | `2` | Minimum occurrence count required for a pattern to be reported. |
| `--json` | Flag | `False` | Output JSON instead of a formatted table. |
| `--db-path` | String | auto-detected | Path to the SQLite database file. |

```bash
# Show recurring dismissed patterns with at least 3 occurrences
uvx myk-pi-tools@latest db patterns --min 3
```

**Return value / effect**

- Prints rows with `path`, `occurrences`, `reason`, and `body_sample`.
- Uses dismissed comments (`not_addressed` / `skipped`) as the source set.

### `db dismissed`

Returns stored dismissed comments for a repository.

| Option | Type | Default | Description |
|---|---|---|---|
| `--owner` | String | `(required)` | Repository owner or organization. |
| `--repo` | String | `(required)` | Repository name. |
| `--json` | Flag | `False` | Output JSON instead of a formatted table. |
| `--db-path` | String | auto-detected | Path to the SQLite database file. |

```bash
uvx myk-pi-tools@latest db dismissed --owner myk-org --repo pi-config --json
```

**Return value / effect**

- Prints dismissed review records for the specified repository.
- Returned rows include `path`, `line`, `body`, `status`, `reply`, `skip_reason`, `author`, `type`, and `comment_id`.
- Includes `not_addressed` and `skipped` comments, plus supported addressed body-comment/Qodo sticky types used for auto-skip logic.

### `db query`

Runs a read-only SQL query against the reviews database.

| Parameter / Option | Type | Default | Description |
|---|---|---|---|
| `sql` | String | `(required)` | SQL statement to execute. |
| `--json` | Flag | `False` | Output JSON instead of a formatted table. |
| `--db-path` | String | auto-detected | Path to the SQLite database file. |

> **Warning:** Only `SELECT` and `WITH` (CTE) queries are accepted. Multiple statements and write-oriented keywords are rejected.

```bash
# Count comments by status
uvx myk-pi-tools@latest db query "SELECT status, COUNT(*) AS cnt FROM comments GROUP BY status"

# JSON output
uvx myk-pi-tools@latest db query "SELECT path, line, status FROM comments LIMIT 5" --json
```

**Return value / effect**

- Prints query results as a table or JSON array.
- Returns an empty result set if the database is missing.
- Exits with an error for disallowed SQL.

### `db find-similar`

Reads a candidate comment from stdin and finds a previously dismissed comment with the same path and similar body text.

| Option | Type | Default | Description |
|---|---|---|---|
| `--owner` | String | `(required)` | Repository owner or organization. |
| `--repo` | String | `(required)` | Repository name. |
| `--threshold` | Float | `0.6` | Minimum similarity score from `0.0` to `1.0`. |
| `--json` | Flag | `False` | Output JSON instead of human-readable text. |
| `--db-path` | String | auto-detected | Path to the SQLite database file. |

```bash
echo '{"path":"src/main.py","body":"Add error handling for edge cases"}' | \
  uvx myk-pi-tools@latest db find-similar --owner myk-org --repo pi-config --json
```

**Return value / effect**

- Reads JSON from stdin with required keys `path` and `body`.
- Prints the best match or `null` / “No similar comment found”.
- Uses exact path match plus Jaccard word-overlap similarity.

## Review Handling (`myk-pi-tools reviews`)

### `reviews fetch`

Fetches review threads for the current PR and writes a normalized review JSON file.

| Parameter / Option | Type | Default | Description |
|---|---|---|---|
| `review_url` | String | `""` | Optional PR review URL or discussion URL for context. |
| `--include-resolved` | Flag | `False` | Include resolved threads in the output JSON. |
| `--user` | String | `None` | Filter threads by author username. |
| `--output-dir` | String | `(required)` | Directory for the output JSON file. |

```bash
uvx myk-pi-tools@latest reviews fetch --output-dir .pi/tmp/
```

**Return value / effect**

- Writes `<output-dir>/pr-<number>-reviews.json`.
- Prints the full normalized JSON payload to stdout; with `--brief`, the path of the file and the numbered tables of `reviews items`.
- Output JSON contains `metadata`, `human`, `qodo`, and `coderabbit` arrays.

### `reviews address`

Applies reply/status updates to a fetched reviews JSON, then posts and stores it.

| Parameter / Option | Type | Default | Description |
|---|---|---|---|
| `--json` | String | newest `pr-*-reviews.json` in `.pi/tmp/` | Reviews JSON path. |
| `--replies` | String | `None` | Mapping file, or `-` for stdin: `<numbers> [status]|<reply>` lines with the numbers of `reviews show` (like `1,3-5 skipped|…`), `<path>:<line>|<reply>` lines, or a `*` line for all pending findings. |
| `--set` | Choice | `addressed` | Target status for matched findings: `addressed`, `skipped`, `not_addressed`, or `failed`. |

```bash
uvx myk-pi-tools@latest reviews address --replies .pi/tmp/replies.txt
```

**Return value / effect**

- Deduplicates thread + sticky findings by (path, line, body-prefix) and applies replies to pending matches.
- Runs the `reviews post` + `reviews store` flow, then prints a one-line digest per finding.
- Exits non-zero if nothing matched or if post/store fail.

### `reviews poll`

Polls for new review activity until actionable feedback or approval is detected.

| Parameter / Option | Type | Default | Description |
|---|---|---|---|
| `review_url` | String | `""` | Optional PR review URL or discussion URL for context. |
| `--source` | String | `coderabbit` | Reviewer source to poll: `coderabbit` or `qodo`. |
| `--output-dir` | String | `(required)` | Directory for the review JSON file. |
| `--exit-on-rate-limit` | Flag | `false` | For `coderabbit`, exit `0` with `{"approved":false,"rate_limited":true,...}` JSON instead of sleeping when rate-limited (actionable comments still take precedence). |
| `--brief` | Flag | `false` | Print only `approved`, `json_path`, the number of `actionable` comments per source and the Qodo state, instead of every comment. |

```bash
# Poll CodeRabbit
uvx myk-pi-tools@latest reviews poll --output-dir .pi/tmp/

# Poll CodeRabbit and exit immediately if rate-limited
uvx myk-pi-tools@latest reviews poll --source coderabbit --exit-on-rate-limit --output-dir .pi/tmp/

# Poll Qodo
uvx myk-pi-tools@latest reviews poll --source qodo --output-dir .pi/tmp/
```

**Return value / effect**

- Loops until one of these conditions is met:
  - approval is detected, or
  - actionable comments are available, or
  - `--exit-on-rate-limit` is set and `coderabbit` is rate-limited (with zero actionable comments).
- Writes `<output-dir>/poll-<source>/pr-<number>-reviews.json`, so two polls do not overwrite each other. With `--brief` the file has only the findings of that source.
- Prints a JSON object to stdout with review data and an `approved` flag when it returns (or `{"approved":false,"rate_limited":true,"source":"coderabbit","wait_seconds":...,"pr_number":...,"owner_repo":...}` on `--exit-on-rate-limit`).
- For `coderabbit`, handles rate-limit and paused-review recovery internally unless `--exit-on-rate-limit` is set.
- For `qodo`, retries stuck reviews and may request sticky-comment re-evaluation before returning.

### `reviews post`

Posts replies and resolves review threads from a processed reviews JSON file.

| Parameter | Type | Default | Description |
|---|---|---|---|
| `json_path` | String | `(required)` | Path to the processed review JSON file. |

```bash
uvx myk-pi-tools@latest reviews post .pi/tmp/pr-42-reviews.json
```

**Return value / effect**

- Reads the JSON produced by `reviews fetch`.
- Posts replies for processed entries and resolves eligible threads.
- Updates the JSON file with posting and resolution timestamps.
- Exits with an error if required replies are empty or too vague.

> **Note:** Qodo sticky findings are code-enforced to require status `addressed`. Non-`addressed` sticky entries are rejected.

### `reviews pending-fetch`

Fetches the authenticated user’s pending PR review and writes a pending-review JSON file.

| Parameter / Option | Type | Default | Description |
|---|---|---|---|
| `pr_url` | String | `(required)` | GitHub PR URL. |
| `--output-dir` | String | `(required)` | Directory for the output JSON file. |
| `--show` | Flag | `False` | Also print the comments, numbered, with their code. |

```bash
uvx myk-pi-tools@latest reviews pending-fetch "https://github.com/owner/repo/pull/123" --output-dir .pi/tmp/
```

**Return value / effect**

- Writes `<output-dir>/pr-<owner>-<repo>-<number>-pending-review.json`.
- Prints the saved file path to stdout.
- Output JSON contains `metadata`, `comments`, and `diff`.

### `reviews pending-update`

Updates accepted pending-review comment bodies, and optionally submits the review.

| Parameter / Option | Type | Default | Description |
|---|---|---|---|
| `json_path` | String | `(required)` | Path to the pending-review JSON file. |
| `--submit` | Flag | `False` | Submit the review after updating comments. Submission only occurs if the JSON metadata also includes a valid `submit_action`. |
| `--refined` | String | `None` | File with the accepted texts by comment number, and the summary of the review: `{"1": "text", "summary": "text"}`. A wrong number changes nothing. |
| `--request-changes` | Flag | `False` | Submit the review with "Request changes" and store its comments for later `/pr-review` runs. |

```bash
uvx myk-pi-tools@latest reviews pending-update .pi/tmp/pr-owner-repo-123-pending-review.json --submit
```

**Return value / effect**

- Updates comments whose status is `accepted` and that include `refined_body`.
- Backfills missing `node_id` values from the GitHub API before applying updates.
- If both `--submit` and JSON metadata `submit_action` are present, submits the review with `COMMENT`, `APPROVE`, or `REQUEST_CHANGES`.
- Exits with an error if required `node_id` values cannot be resolved.

### `reviews items`, `reviews show`, `reviews outcome`, `reviews waiver`

Used by `/review-handler`, so the model does not write tables or check GitHub states itself.

| Command | Prints |
|---|---|
| `reviews items <json>` | Markdown tables of every item that `reviews fetch` stored in the file, numbered over all sources |
| `reviews show <json>` | Every finding that still needs an answer in full, once, with the number that `reviews address` takes |
| `reviews outcome <pr>` | Findings of a PR that were answered without a code change, and the ones still open, from the review database |
| `reviews waiver [url] --output-dir <dir>` | JSON: whether the loop may end without a rate-limited CodeRabbit (`waive`), what to do `next`, and the `failed` checks |

### `reviews status`

Shows stored review status for a PR and generates an HTML report.

| Option | Type | Default | Description |
|---|---|---|---|
| `--pr` | Integer | auto-detect | PR number. If omitted, the command tries to detect the current branch’s PR. |
| `--output-dir` | String | `(required)` | Directory for the generated HTML report. |

```bash
uvx myk-pi-tools@latest reviews status --output-dir .pi/reports/

uvx myk-pi-tools@latest reviews status --pr 42 --output-dir .pi/reports/
```

**Return value / effect**

- Writes `<output-dir>/review-status-<pr>.html`.
- Prints a terminal table and the HTML report location.
- If no PR can be auto-detected and `--pr` is omitted, lists PRs present in the local reviews database instead of generating a report.

> **Tip:** Use this command against stored review data after `reviews store`. See [Automating Code Reviews](automating-code-reviews.html) for review-loop usage.

### `reviews ask-qodo`

Posts a `/qodo` comment on a PR and waits for a matching reply.

| Parameter | Type | Default | Description |
|---|---|---|---|
| `args` | String | `(required)` | Question text, or `--pr owner/repo <pr_number> <question>` to target a specific PR. |

```bash
# Auto-detect the current PR
uvx myk-pi-tools@latest reviews ask-qodo "What edge cases are missing?"

# Target a specific PR
uvx myk-pi-tools@latest reviews ask-qodo --pr myk-org/pi-config 42 "What edge cases are missing?"
```

**Return value / effect**

- Prints Qodo’s reply body to stdout.
- Auto-detects the current PR if `--pr` is not provided.
- Exits with code `1` if the question is empty, the post fails, or no matching reply arrives before timeout.

### `reviews store`

Stores a completed review JSON payload in the local SQLite database.

| Parameter | Type | Default | Description |
|---|---|---|---|
| `json_path` | String | `(required)` | Path to the completed review JSON file. |

```bash
uvx myk-pi-tools@latest reviews store .pi/tmp/pr-42-reviews.json
```

**Return value / effect**

- Stores review metadata and comment rows in `<project-root>/.pi/data/reviews.db`.
- Anchors the stored review to the current commit SHA.
- Deletes the source JSON file after successful storage.

## Merge Conflicts (`myk-pi-tools conflicts`)

Used by the `conflict-resolver` agent. The commands work while a merge, rebase, cherry-pick or revert has conflicts.
Paths are relative to the current folder; without paths, `show` covers every file with a conflict.

| Command | What it does |
|---|---|
| `conflicts show [files]` | Prints the operation, which side is "ours" (swapped in a rebase), the commits of both sides per file, and each conflict with its line numbers and the common base. Lock files and deleted files get a hint instead. |
| `conflicts union <files>` | Keeps the lines of both sides, ours first, where both only added lines and have no line in common, brackets aside. Every other conflict stays as it is. |
| `conflicts check [--stage]` | Fails and lists file and line while a conflict marker is left that was in neither version before. With `--stage` it runs `git add` for the resolved files, and names links, lock files and deleted files it took as they are. |

`union` decides by text alone, so read the joined part: two functions with the same name, or an order that matters, need a hand.
The orchestrator may run `show` and `check`, but not `union` or `check --stage`: those belong to the `conflict-resolver` agent.

## Memory Management (`myk-pi-tools memory`)

### Global Option (`memory` group)

This option applies to every `memory` subcommand.

| Option | Type | Default | Description |
|---|---|---|---|
| `--file-path` | String | auto-detected | Path to the memory topics directory. If omitted, uses `<git-root>/.pi/memory/topics/`. |

```bash
uvx myk-pi-tools@latest memory --file-path /tmp/topics show
```

**Return value / effect**

- Overrides the default per-repository topics directory for the current invocation.

### `memory add`

Adds a memory entry to a topic file.

| Option | Type | Default | Description |
|---|---|---|---|
| `--category`, `-c` | String | `(required)` | Memory category: `lesson`, `decision`, `mistake`, `pattern`, `done`, or `preference`. |
| `--summary`, `-s` | String | `(required)` | One-line memory text. |
| `--pinned` | Flag | `False` | Store the entry as pinned. |

```bash
# Learned memory
uvx myk-pi-tools@latest memory add -c lesson -s "Cache mounts need uid"

# Pinned memory
uvx myk-pi-tools@latest memory add -c preference -s "Always use uv run" --pinned
```

**Return value / effect**

- Appends a markdown entry to the category’s topic file.
- Category-to-file mapping:
  - `preference` → `preferences.md`
  - `lesson` → `lessons.md`
  - `pattern` → `patterns.md`
  - `decision` → `decisions.md`
  - `done` → `completions.md`
  - `mistake` → `mistakes.md`
- Pinned entries are written with `*(pinned)*`.

### `memory show`

Prints all topic files as merged markdown.

| Option | Type | Default | Description |
|---|---|---|---|
| `--file-path` | String | auto-detected | Global `memory` option. |

```bash
uvx myk-pi-tools@latest memory show
```

**Return value / effect**

- Prints merged topic-file contents to stdout.
- Reads all `*.md` files from the topics directory in filename order.

### `memory migrate`

Migrates legacy SQLite memory data into topic files.

| Option | Type | Default | Description |
|---|---|---|---|
| `--file-path` | String | auto-detected | Global `memory` option. |

```bash
uvx myk-pi-tools@latest memory migrate
```

**Return value / effect**

- Reads `memories.db` from the parent memory directory.
- Writes migrated entries as learned topic-file entries.
- Deletes legacy files after migration: `memories.db`, `dreams.md`, and `dreams.lock`.
- Prints a migration summary to stderr.

### `memory forget`

Removes a matching memory entry.

| Option | Type | Default | Description |
|---|---|---|---|
| `--category`, `-c` | String | `(required)` | Memory category. |
| `--summary`, `-s` | String | `(required)` | Exact entry text to remove. |
| `--file-path` | String | auto-detected | Global `memory` option. |

```bash
uvx myk-pi-tools@latest memory forget -c mistake -s "Used sleep for polling"
```

**Return value / effect**

- Removes the matching learned or pinned line from the category topic file.
- Removes the matching entry hash from `memory-scores.json` if present.
- Prints either `Forgotten: ...` or `Not found: ...`.

### `memory path`

Prints the active memory topics directory.

| Option | Type | Default | Description |
|---|---|---|---|
| `--file-path` | String | auto-detected | Global `memory` option. |

```bash
uvx myk-pi-tools@latest memory path
```

**Return value / effect**

- Prints the absolute path to the active topics directory.

### `memory status`

Prints the memory enforcement-honesty inventory.

| Option | Type | Default | Description |
|---|---|---|---|
| `--file-path` | String | auto-detected | Global `memory` option. |

```bash
uvx myk-pi-tools@latest memory status
```

**Return value / effect**

- Prints:
  - active topics path,
  - injected topic-entry count,
  - code-tier enforced-entry count.
- Lists code-tier entries when present.
- Reads `memory-scores.json` from the parent memory directory.

> **Tip:** See [Implementing Command Guards](safety-enforcements.html) for enforcement behavior and [Memory Architecture](memory-architecture.html) for storage and scoring details.

## Related Pages

- [Built-in Workflow Commands](built-in-workflows.html)
- [Automating Code Reviews](automating-code-reviews.html)
- [Curating Project Memory](curating-project-memory.html)
- [Configuration & Settings](configuration.html)
