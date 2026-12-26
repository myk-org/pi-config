---
description: Refine pending PR review comments with AI before submitting
argument-hint: "<PR URL> [instructions]"
---

## Raw Arguments

```text
$ARGUMENTS
```

# Refine Pending Review

The user started a review on GitHub and wrote comments. Improve their texts, then submit the review if the user wants it.
Change or submit nothing without the user's explicit yes.

`PROJECT_TMP_DIR` is `getProjectTmpDir(cwd)`. Without a PR URL, stop with: "PR URL required. Usage: `/refine-review https://github.com/owner/repo/pull/123`"

1. Read the comments:

   ```bash
   uvx myk-pi-tools@latest reviews pending-fetch --show --output-dir "${PROJECT_TMP_DIR}" "<PR_URL>"
   ```

   It prints the path of a JSON file, then every comment with its number and code. The file also has the whole diff (`diff`); search in it only when
   the shown code is not enough.

2. Write a better version of each comment: clear, short, professional, with a concrete fix or a code suggestion where possible. Keep the
   intent and the facts, and follow the instructions after the URL.

3. Show each comment as `#<number> (<path>:<line>)` with `Original:` and `Refined:`. Then ask in one `ask_user` call:
   - which versions to use: all refined, some numbers, or the originals. The user may also give an own text for a number; show that comment again.
   - whether to submit with **Request changes**, and an optional summary, or to keep the review pending.

4. Write the accepted texts, only of comments that change, and the summary if there is one, to `<json_path>.refined`:
   `{"1": "text", "3": "text", "summary": "text"}`. Never put these texts into a command. Then run:

   ```bash
   uvx myk-pi-tools@latest reviews pending-update "<json_path>" --refined "<json_path>.refined" --request-changes
   ```

   Leave out `--request-changes` to keep the review pending, and `--refined` when there is nothing to write. The command updates the comments, submits,
   and stores them for later `/pr-review` runs. "Not found" means that the review was already submitted or deleted on GitHub.

5. Tell the user how many comments changed, whether the review was submitted, and the PR URL.
