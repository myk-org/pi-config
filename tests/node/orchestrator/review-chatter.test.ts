/**
 * Review replies ("Thanks for the update…") must never be shown as review findings (issue #1974).
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { firstSentence, isReviewChatter } from "../../../extensions/orchestrator/review-learning.js";

const CHATTER_SAMPLES = [
    "Thanks for the update. The change addresses finding 1 cleanly.",
    "Thank you for addressing the feedback!",
    "Finding 1 is addressed in the latest commit.",
    "Findings 1 and 2 are addressed.",
    "The reported changes address the locking race.",
    "The changes address the previous concern.",
    "The extraction improves testability, but it does not fully address either active finding:",
    "This revision only partially addressed the race condition.",
    "Finding 2 still needs direct tests before merge.",
    "Looks good to me after the latest revision.",
    "No remaining findings in this PR.",
    "src/api.ts: Thanks for the update. The change addresses finding 1.",
  ];

describe("conversational review-chatter filter in TS (#1974)", () => {
  it("drops conversational chatter and keeps actionable findings", () => {
    for (const sample of CHATTER_SAMPLES) {
      assert.equal(isReviewChatter(sample), true, `expected chatter: ${sample}`);
      assert.equal(firstSentence(sample), "", `firstSentence must drop chatter: ${sample}`);
    }
    for (const title of [
      "Missing null guard on user payload",
      "New parser still needs direct tests for malformed input",
      "Partially addressed locking still leaves a race under concurrent rotation",
      "Retry handler does not address findings from timeout telemetry",
    ]) {
      assert.equal(isReviewChatter(title), false, `must not drop actionable finding: ${title}`);
      assert.equal(firstSentence(title), title);
    }
    // Chatter only in a later paragraph must not reject an actionable title.
    assert.equal(
      firstSentence("Validate auth header on webhook requests\n\nNote: this update partially addressed an earlier note."),
      "Validate auth header on webhook requests",
    );
  });
});
