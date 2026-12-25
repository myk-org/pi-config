import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../shared/logger.js";

const log = createLogger("stable-codemode-section");

const SECTION = "codemode";
const NAMESPACE_INTRO = "Namespaces of tools scripts can call";
/** Pi's mark for a namespace without tools yet. A call to one of its tools waits for it, marked or not. */
const CONNECTING_NOTE = / \(connecting: [^)]*\)/;
const NAMESPACE_LINE = /^- ([\w-]+)(?:: (.*))?$/;

function namespaces(lines: string[]): Map<string, string> {
  const found = new Map<string, string>();
  for (const line of lines) {
    const name = NAMESPACE_LINE.exec(line)?.[1];
    if (name !== undefined) found.set(name, line);
  }
  return found;
}

/** The part before the namespaces: the tools that belong to none. */
function ungroupedPart(lines: string[]): string {
  const end = lines.findIndex((line) => line.startsWith(NAMESPACE_INTRO));
  return (end === -1 ? lines : lines.slice(0, end)).join("\n");
}

/** Whether two lines differ only in where Pi cut the description to fit its budget. */
function sameButCut(a: string, b: string): boolean {
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.endsWith("…") && long.replace(/…$/, "").startsWith(short.slice(0, -1).trimEnd());
}

/**
 * The `codemode` section to send: `current` without the connecting marks, worded as in `previous`
 * (what the model has) where only the connection state changed. A changed section replaces the
 * system prompt, and most providers then drop the cache of the whole conversation.
 */
export function stableCodemodeSection(current: string, previous: string | undefined): string {
  const marked = current.split("\n");
  const lines = marked.map((line) => (line.startsWith("- ") ? line.replace(CONNECTING_NOTE, "") : line));
  if (previous === undefined) return lines.join("\n");
  // A connecting server has no description and no tools yet: what the model has says more.
  const connecting = new Set(namespaces(lines.filter((line, i) => line !== marked[i])).keys());

  const previousLines = previous.split("\n");
  const known = namespaces(previousLines);
  const kept = lines.map((line) => {
    const name = NAMESPACE_LINE.exec(line)?.[1] ?? "";
    const before = known.get(name)?.replace(CONNECTING_NOTE, "");
    return before !== undefined && (connecting.has(name) || sameButCut(line, before)) ? before : line;
  });
  // The whole text, because a listed server can also have the declarations of its tools below its line.
  const now = namespaces(kept);
  const sameServers = now.size === known.size && [...now].every(([name, line]) => known.get(name) === line);
  if (connecting.size > 0 && sameServers && ungroupedPart(kept) === ungroupedPart(previousLines)) return previous;
  return kept.join("\n");
}

/** The `codemode` section the model has: the last one a system message of this branch set. */
function sentSection(ctx: any): string | undefined {
  const branch: any[] = ctx?.sessionManager?.getBranch?.() ?? [];
  for (let i = branch.length - 1; i >= 0; i--) {
    const message = branch[i]?.type === "message" ? branch[i].message : undefined;
    if (message?.role !== "system" || message.sections?.[SECTION] === undefined) continue;
    const text = message.sections[SECTION];
    if (typeof text !== "string") return undefined;
    return text.replace(/^<codemode>\n/, "").replace(/\n<\/codemode>$/, "");
  }
  return undefined;
}

/** Pi's own `codemode` extension runs after this one, so its write to the section is caught, not read. */
export function registerStableCodemodeSection(pi: ExtensionAPI): void {
  pi.on("before_agent_start", (event: any, ctx) => {
    const sections = event?.systemPromptOptions?.sections;
    if (!sections) return;
    const sent = sentSection(ctx);
    let text: unknown = sections[SECTION];
    Object.defineProperty(sections, SECTION, {
      configurable: true,
      enumerable: true,
      get: () => text,
      set: (written: unknown) => {
        text = typeof written === "string" ? stableCodemodeSection(written, sent) : written;
        if (text !== written) log.debug("codemode_section_kept_stable");
      },
    });
  });
}
