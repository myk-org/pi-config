---
name: test-driven-development
description: "Write few tests that catch real bugs. Use when a bug fix or risky logic (security, parsing, data loss, state changes) needs a test, or when the user asks for tests or TDD."
---

# Tests That Catch Real Bugs

A test is worth its cost only if it fails when real behavior breaks. Every other test costs time and tokens on each change and catches nothing.

## When to write a test

Write one when a mistake would do harm and nobody would notice at once:

- a bug you fix: one test that fails without the fix
- security, permission, and guard logic
- parsers and data formats
- state changes that can lose or mix up data
- a contract that other code or other programs depend on

Do not write one for UI text, docs, prompts, settings lists, logging, simple wrappers, or code the type checker already proves. Do not write one per function or per branch.

Follow the project's own test rules first. If the user asks for more tests or for strict TDD, do that.

## How

1. **Bug fix:** write the failing test first and see it fail for the right reason. Then fix the bug.
2. **New logic:** write the test before or after the code, whichever is quicker. If it was written after, break the code once to see the test fail.
3. Run only the tests of the files you changed while you work. Run the full suite once at the end, or leave it to the commit hooks if they run it.

Never delete working code because its test came later.

## A good test

- Calls the real entry point and checks the result, not how it was reached.
- Puts related cases in one table (`for (const [input, expected] of cases)`, `@pytest.mark.parametrize`). Do not split them into one test each.
- Goes into the existing test file of the module.
- Unit test: uses fakes for ports, processes, files, services, and accounts. Only an integration test whose subject is that boundary uses an isolated real one, such as a test container.

## Delete a test that

- cannot fail, or repeats the code it tests
- only checks wording, styling, an incidental count, or that a source file contains some text. Keep a test of a real limit, such as a quota or queue size.
- breaks on a refactoring that changes no behavior
- checks a library, a mock, or a feature that is gone

When a change breaks a test on purpose, first ask whether the test still proves something. If it does not, delete it instead of repairing it.
