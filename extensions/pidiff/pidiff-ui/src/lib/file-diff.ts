import type { FileDiffMetadata } from "@pierre/diffs";

export type LineCounts = { added: number; removed: number };

export function countChangedLines(diff: Pick<FileDiffMetadata, "hunks">): LineCounts {
  const counts = { added: 0, removed: 0 };
  for (const hunk of diff.hunks) {
    counts.added += hunk.additionLines;
    counts.removed += hunk.deletionLines;
  }
  return counts;
}

/** The changes of one file as a patch, for the Copy button. */
export function toPatch(diff: Pick<FileDiffMetadata, "name" | "hunks" | "additionLines" | "deletionLines">): string {
  const lines = [`--- a/${diff.name}`, `+++ b/${diff.name}`];
  const add = (prefix: string, source: readonly string[], from: number, count: number) => {
    for (let i = from; i < from + count; i++) {
      const text = source[i] ?? "";
      lines.push(prefix + text.replace(/\n$/, ""));
      if (!text.endsWith("\n")) lines.push("\\ No newline at end of file");
    }
  };
  for (const hunk of diff.hunks) {
    lines.push(
      `@@ -${hunk.deletionStart},${hunk.deletionCount} +${hunk.additionStart},${hunk.additionCount} @@`,
    );
    for (const part of hunk.hunkContent) {
      if (part.type === "context") {
        add(" ", diff.additionLines, part.additionLineIndex, part.lines);
      } else {
        add("-", diff.deletionLines, part.deletionLineIndex, part.deletions);
        add("+", diff.additionLines, part.additionLineIndex, part.additions);
      }
    }
  }
  return `${lines.join("\n")}\n`;
}
