# Improve an existing skill

Make it faster, cheaper and correct. Its purpose and its safety rules stay.

Do it yourself, not with an agent: a bad skill costs again in every session that uses it. For several skills:

- Do step 1 for **all** of them first, so that every backup exists before the first change.
- Then finish one after another. At most about 60,000 tokens of skill text (step 1 shows the sizes) in one session: do the most
  used ones first, and tell the user which ones are left for a new session.

## 1. Measure and save

```bash
python3 <skill-builder folder>/scripts/skillstat.py --use <skill folder>...   # size, use, broken references
readlink -f <skill folder>; cp -a <skill folder> <a backup outside every skill folder>
```

- Start with skills that are large **and** used often. Tell the user when one is never used; do not delete it.
- Links: edit the real file, and find out who else uses it. In a Git repository do not commit unless asked.
- Skills of an installed package are overwritten by updates: propose the change to its project instead.

## 2. Learn what really happens

- Read the whole skill, its other files and its scripts.
- Look at two or three real sessions that used it (`~/.pi/agent/sessions`, `~/.claude/projects`), if you may read them.
  Note which commands ran again and again, where the model retried, waited or asked, and which rules it did not follow.
  Session logs hold secrets: never copy values out of them.
- Write down the **contract** in a few lines, for step 5: when it is used, what comes out, every "never", "always" and
  "ask first", the order that matters, and who approves what.

## 3. Check every fact today

Run or look up each command, option, path, URL, port, name and version, without changing anything. Old skills are often
wrong: options that were removed, files that moved, "known" problems that were fixed long ago. Correct them from what you
saw, not from memory. When two rules contradict each other, find out which one the user follows, or ask.

## 4. Rewrite

**Move into a script** what always goes the same way: collecting facts, several commands in a row, polling, parsing,
filling in templates, cleanup. Besides the rules in `SKILL.md`, a good script

- runs independent, slow parts at the same time, and waits by itself, so that no model turn is spent on waiting
- skips what is done, and reads back what it wrote
- has `--dry-run` when it writes to a shared system, and checks before it deletes
- takes secrets from the environment or a password manager, and never prints them or puts them on a command line
- needs only what is installed already (shell, Python standard library, `gh`)

**Keep in the text**, in this order: what it is for, the command, how to choose, what needs judgment, the hard rules, what
to do on failure.

- Delete repetition, history, what the script already guarantees, what any model knows, and long example output. One rule,
  one place, one sentence, with the reason when it is not obvious.
- Tables for choices, numbered steps for an order. Positive instructions; "never" only for real dangers.
- Give work that needs no thinking to no model at all, or to a cheap one. Never lower the quality of a judgment for it.
- Keep the other frontmatter fields as they are, and `MANDATORY` when the description had it.

## 5. Compare with the contract

Go through the old text rule by rule: kept, now in the script, or dropped because … . A safety rule, an approval or a user
preference is never dropped silently. When you are not sure that something is still wanted, keep it and ask.

## 6. Test

1. Scripts: `shellcheck` or `python3 -m py_compile`; every mode; the failures (wrong argument, not found, already done).
   Real systems only read-only or with `--dry-run`; for writes use a stand-in or a throwaway folder. Never create test
   tickets, issues, messages or releases.
2. Run `skillstat.py` again: it must not report a missing file or program. A skill that became longer needs a reason (a wrong
   or missing fact); otherwise shorten it.
3. If you can, let a cheap model use the new skill in a real, harmless task. If it picks the wrong command or asks what the
   text should have answered, fix the text and try again.

4. Finish with `skill_adopt(action="improved", name="<name>")`. It runs the check and records the builder's version. When it
   reports a problem, fix that and call it again.

## 7. Report

A table: skill, size before and after, what a script does now, model steps saved. Then the wrong facts that you corrected,
the rules that you dropped and why, what you could not test, and where the backup is.
