---
description: Handle CodeRabbit rate limits - waits and re-triggers review automatically
argument-hint: "[PR number or URL]"
---

## Raw Arguments

```text
$ARGUMENTS
```

# CodeRabbit Rate Limit Handler

Start this with `background_command` (`runtime` codemode namespace), then end your turn. The result arrives as a message.

```bash
uvx myk-pi-tools@latest coderabbit retry <raw arguments>
```

Without arguments it takes the PR of the current branch. It checks the rate limit, waits for the rest of it, asks CodeRabbit for a review and waits until that starts.

Tell the user the result: `not_rate_limited`, review started, or the error. When it warns about a fallback, the waiting time was only an estimate.
