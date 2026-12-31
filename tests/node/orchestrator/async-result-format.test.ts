import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { formatAsyncResultOutput, reviewerOutputArchivePath } from "../../../extensions/orchestrator/async-result-format.js";

const outputPath = "/project/.pi/tmp/code-reviewer-docs-1/output.log";
const oversizedReviewerJson = JSON.stringify({
  findings: Array.from({ length: 100 }, (_, index) => ({
    file: `src/file-${index}.ts`, line: index + 1, description: "Sensitive finding detail ".repeat(10),
  })),
});

describe("formatAsyncResultOutput (issue #801)", () => {

  it("contains traversal-shaped job identifiers below the archive root", () => {
    const archivePath = reviewerOutputArchivePath(
      "/project/.pi/tmp",
      "code-reviewer-x/../../../../target/file",
    );

    assert.match(archivePath, /^\/project\/\.pi\/tmp\/reviewer-results\/[a-f0-9]{64}\.json$/);
  });

  it("replaces oversized reviewer JSON with valid, content-free metadata", () => {
    const delivered = formatAsyncResultOutput("code-reviewer-docs", oversizedReviewerJson, outputPath);

    assert.ok(delivered.length <= 3000);
    assert.deepEqual(JSON.parse(delivered), {
      truncated: true,
      format: "json",
      outputBytes: Buffer.byteLength(oversizedReviewerJson, "utf8"),
      outputPath,
    });
    assert.ok(!delivered.includes("Sensitive finding detail"));
  });
});
