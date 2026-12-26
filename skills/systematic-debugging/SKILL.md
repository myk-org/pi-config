---
name: systematic-debugging
description: "4-phase root cause debugging: understand bugs before fixing. Use when debugging bugs, test failures, crashes, or regressions before proposing a fix."
---

# Systematic Debugging

**No fix before you know the root cause**, also when the bug looks simple or time is short. A fix for a symptom moves the bug.

## 1. Find the root cause

- Read the whole error and stack trace. Search the code for the exact message.
- Reproduce it with the smallest command that fails every time. If it fails only sometimes, collect more data instead of guessing.
- Look at what changed: `git log --oneline -10 -- <path>`, `git diff`, dependencies, configuration. When an older commit works, let
  `git bisect run <command>` find the change.
- Follow the bad value upstream to the place that creates it.
- With several components, log what goes in and out of each one, run once, and see where it breaks.

## 2. Compare with something that works

Find similar code that works, read it completely, and list every difference. Do not assume that one "can't matter".

## 3. Test one hypothesis

Say "X is the cause, because Y", and make the smallest change that can prove it wrong. If it was wrong, undo the change before the next hypothesis.
If you don't understand something, say so.

## 4. Fix it

1. Write a test that fails because of the bug (`test-driven-development` skill).
2. Fix the cause, with nothing else in the same change.
3. Run that test, then the tests around it.

**After three failed fixes, stop.** When each fix shows a new problem somewhere else, the design is wrong, not the line. Tell the user what each
attempt showed and which design change you suggest, before you try a fourth.
