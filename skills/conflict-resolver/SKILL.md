---
name: conflict-resolver
description: "Resolve git merge/rebase/cherry-pick conflicts by analyzing git history, commit intent, and code context. Use when merge, rebase, or cherry-pick conflicts."
---

# Git Conflict Resolver

**If you can start subagents, give the conflict to the `conflict-resolver` agent and stop here.** It knows these steps.

1. `uvx myk-pi-tools@latest conflicts show` prints the operation, who "ours" is, the commits of both sides, and each
   conflict with its base.
2. `uvx myk-pi-tools@latest conflicts union <files>` keeps both sides where both only added lines. Read the result.
3. Resolve the rest by hand: compare each side with the base, and keep both changes when they fit together.
   A security or bug fix wins over a feature, and a feature over style.
4. `uvx myk-pi-tools@latest conflicts check --stage` refuses while markers are left, then stages the files.
5. Run the project's checks for what you touched. The caller commits or continues the operation.

- **In a rebase, ours and theirs are swapped**: ours is the branch you rebase onto.
- **Never merge a lock file by hand.** Resolve the manifest, then generate the lock file again.
- **Deleted on one side, changed on the other:** find out why the file was deleted before you choose.
- **Never** take one side for all files, reset away a side, force-push, or skip hooks.
