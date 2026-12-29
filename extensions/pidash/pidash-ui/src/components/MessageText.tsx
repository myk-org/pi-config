import type { ReactNode } from "react";

/** A fenced block, or a table: both need fixed-width letters to line up. */
const BLOCK = /(^```[^\n]*\n[\s\S]*?(?:^```[ \t]*$|(?![\s\S]))|(?:^[ \t]*\|.*(?:\n|$))+)/m;
const INLINE = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\(https?:\/\/[^\s()]+\)|^#{1,6} .+$)/m;

type Render = (text: string) => ReactNode;

function inline(text: string, render: Render): ReactNode {
  return text.split(INLINE).map((piece, j) => {
    if (j % 2 === 0) return <span key={j}>{render(piece)}</span>;
    if (piece.startsWith("`")) {
      return <code key={j} className="rounded bg-secondary px-1 py-0.5 font-mono text-[0.9em]">{render(piece.slice(1, -1))}</code>;
    }
    if (piece.startsWith("[")) {
      const split = piece.lastIndexOf("](");
      return (
        <a key={j} href={piece.slice(split + 2, -1)} target="_blank" rel="noopener noreferrer" className="text-primary underline underline-offset-2">
          {inline(piece.slice(1, split), render)}
        </a>
      );
    }
    return <strong key={j} className="font-semibold">{inline(piece.replace(/^#+ |^\*\*|\*\*$/g, ""), render)}</strong>;
  });
}

/**
 * Message text with code, tables, links, bold text and headings set apart. Everything stays text (no HTML), and a
 * pattern that does not match is shown as it was written.
 */
export function MessageText({ text, render }: { text: string; render: Render }) {
  return text.split(BLOCK).map((part, i) => {
    if (i % 2 === 1) {
      const code = part.startsWith("```") ? part.replace(/^```[^\n]*\n/, "").replace(/\n?```[ \t]*$/, "") : part.trimEnd();
      return (
        <pre key={i} className="my-1.5 overflow-x-auto whitespace-pre rounded-lg border border-border bg-card p-3 font-mono text-xs [overflow-wrap:normal]">
          {render(code)}
        </pre>
      );
    }
    return <span key={i}>{inline(part, render)}</span>;
  });
}
