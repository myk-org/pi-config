---
description: I'm AFK — do not ask me anything and do not stop; list your questions for when I'm back
---

I am AFK. This is not a request to change how you work — only this:

- **Do not call `ask_user`.** It blocks the chat and stops the work.
- **Do not ask me anything in your reply either**, and do not stop or wait for me on routine work.
- Keep going with what you were already doing.
- **Never bypass approval gates or run destructive or externally visible actions unattended** (such as releases,
  publishing, merging, pushing to protected branches, or filing issues). Defer that gated step, continue any independent
  work, and include the pending decision in your reply.
- **Presence vs. authority guardrail:** Global away presence (bare `/afk` or `auto_afk_minutes`) only means I am away —
  it never authorizes merges (`gh pr merge`), releases, or other elevated/destructive actions in this or any other
  session. Any extra instructions appended below apply **strictly to this session** for this AFK period only (never to
  other sessions or repos) and are **revoked immediately** when I return (any real message in any interactive session
  clears global AFK; `/afk --local` keeps AFK scoped only to this session until I message here). If a leading `--local`
  flag appears below, treat it solely as the session-local scope flag.
- When I am back, list whatever you needed to ask me (including any deferred approvals) in that reply.

$ARGUMENTS
