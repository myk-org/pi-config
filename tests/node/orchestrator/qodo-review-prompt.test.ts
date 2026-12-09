import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { qodoReviewArgumentCompletions } from "../../../extensions/orchestrator/extended-autocomplete.js";
import { isolatedChildEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

describe("qodo-review prompt safety boundaries", () => {
  it("preserves raw argument handoff, default approval, and no-forge boundary", () => {
    const prompt = readFileSync(new URL("../../../prompts/qodo-review.md", import.meta.url), "utf8");
    assert.match(prompt, /\$ARGUMENTS/);
    assert.match(prompt, /ask_user/);
    assert.match(prompt, /Never commit, push, create a PR/);
  });
});

describe("qodo-review autocomplete", () => {
  it("offers all constrained flags and enforces exclusive depth + ticket URL handling", () => {
    assert.deepEqual(
      qodoReviewArgumentCompletions("")?.map(({ label }) => label),
      ["--autofix", "--fast", "--deep", "--ticket"],
    );
    assert.deepEqual(
      qodoReviewArgumentCompletions("--fast ")?.map(({ label }) => label),
      ["--autofix", "--ticket"],
    );
    assert.equal(qodoReviewArgumentCompletions("--ticket "), null);
    assert.equal(qodoReviewArgumentCompletions("--ticket https://example.test/T-1"), null);
    assert.deepEqual(
      qodoReviewArgumentCompletions("--ticket https://example.test/T-1 ")?.map(({ label }) => label),
      ["--autofix", "--fast", "--deep", "--ticket"],
    );
    assert.deepEqual(
      qodoReviewArgumentCompletions("--ticket https://example.test/T-1 --fast ")?.map(({ label }) => label),
      ["--autofix", "--ticket"],
    );
  });

  it("never writes ticket URLs or pathspecs into debug logs", () => {
    const home = makeTempDir("qodo-autocomplete-log-");
    try {
      const script = `
        const { setGlobalSessionId } = await import(${JSON.stringify(new URL("../../../extensions/shared/file-logger.ts", import.meta.url).href)});
        const { qodoReviewArgumentCompletions } = await import(${JSON.stringify(new URL("../../../extensions/orchestrator/extended-autocomplete.ts", import.meta.url).href)});
        setGlobalSessionId("test-session");
        qodoReviewArgumentCompletions("--ticket https://secret:password@example.test/T-1?token=private /private/path --fast "); // pragma: allowlist secret — synthetic test URL
      `;
      const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
        encoding: "utf8",
        env: isolatedChildEnv(home, { __PI_PARENT_SESSION_ID: "", PI_LOG_AUTOCOMPLETE: "debug" }),
      });
      assert.equal(result.status, 0, result.stderr || result.stdout);
      const body = readFileSync(join(home, ".pi/logs/autocomplete/test-session/main.log"), "utf8");
      assert.match(body, /Completing qodo-review arguments/);
      assert.doesNotMatch(body, /secret|password|private|example\.test|T-1/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
