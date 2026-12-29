import { Fragment, type ReactNode } from "react";

/** A fenced block, or a table. */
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

const TABLE_RULE = /^[ \t]*\|[ \t:|-]*-[ \t:|-]*$/;

/** Cells of one table row: a bar after a backslash or inside code belongs to the cell. */
function cells(line: string): string[] {
  const out = [""];
  for (const piece of line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").match(/\\.|`[^`]*`|[^]/g) ?? []) {
    if (piece === "|") out.push("");
    else out[out.length - 1] += piece === "\\|" ? "|" : piece;
  }
  return out.map((c) => c.trim());
}

function table(text: string, render: Render): ReactNode {
  const [head, rule, ...rows] = text.trimEnd().split("\n");
  if (!rule || !TABLE_RULE.test(rule)) return null;
  const cell = "border border-border px-2.5 py-1.5 text-left align-top";
  return (
    <div className="my-1.5 overflow-x-auto whitespace-normal">
      <table className="border-collapse">
        <thead><tr>{cells(head).map((c, i) => <th key={i} scope="col" className={`${cell} bg-secondary font-semibold`}>{inline(c, render)}</th>)}</tr></thead>
        <tbody>{rows.map((row, r) => <tr key={r}>{cells(row).map((c, i) => <td key={i} className={cell}>{inline(c, render)}</td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}

/**
 * Message text with code, tables, links, bold text and headings set apart. Everything stays text (no HTML), and a
 * pattern that does not match is shown as it was written.
 */
export function MessageText({ text, render }: { text: string; render: Render }) {
  return text.split(BLOCK).map((part, i) => {
    if (i % 2 === 1) {
      const asTable = part.startsWith("```") ? null : table(part, render);
      if (asTable) return <Fragment key={i}>{asTable}</Fragment>;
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
