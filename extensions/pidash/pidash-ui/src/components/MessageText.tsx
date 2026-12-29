import type { ReactNode } from "react";

/** A fenced block, or a table: both need fixed-width letters to line up. */
const BLOCK = /(^```[^\n]*\n[\s\S]*?(?:^```[ \t]*$|(?![\s\S]))|(?:^[ \t]*\|.*(?:\n|$))+)/m;
const INLINE = /(`[^`\n]+`|\*\*[^*\n]+\*\*|^#{1,6} .+$)/m;

/**
 * Message text with code, tables, bold text and headings set apart. Everything stays text (no HTML), and a
 * pattern that does not match is shown as it was written.
 */
export function MessageText({ text, render }: { text: string; render: (text: string) => ReactNode }) {
  return text.split(BLOCK).map((part, i) => {
    if (i % 2 === 1) {
      const code = part.startsWith("```") ? part.replace(/^```[^\n]*\n/, "").replace(/\n?```[ \t]*$/, "") : part.trimEnd();
      return (
        <pre key={i} className="my-1.5 overflow-x-auto whitespace-pre rounded-lg border border-border bg-card p-3 font-mono text-xs [overflow-wrap:normal]">
          {render(code)}
        </pre>
      );
    }
    return part.split(INLINE).map((piece, j) => {
      const key = `${i}-${j}`;
      if (j % 2 === 0) return <span key={key}>{render(piece)}</span>;
      if (piece.startsWith("`")) {
        return <code key={key} className="rounded bg-secondary px-1 py-0.5 font-mono text-[0.9em]">{render(piece.slice(1, -1))}</code>;
      }
      return <strong key={key} className="font-semibold">{render(piece.replace(/^#+ |^\*\*|\*\*$/g, ""))}</strong>;
    });
  });
}
