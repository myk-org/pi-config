/** Whether a live session of another program (claude, codex) still has the transcript Pi sends. */
import { createHash } from "node:crypto";
import type { Message, Tool } from "@earendil-works/pi-ai";

/**
 * Identifies a message, so a live session can tell whether Pi's transcript still continues it.
 * An assistant message counts by its text and tool call ids: Pi may normalize tool arguments.
 */
export function fingerprint(message: Message): string {
	const hash = createHash("sha256").update(message.role);
	const add = (value: unknown) => hash.update("\0").update(typeof value === "string" ? value : (JSON.stringify(value) ?? ""));
	switch (message.role) {
		case "system":
			add(message.content);
			add(message.sections);
			add(message.toolsAdded);
			add(message.toolsRemoved);
			break;
		case "assistant":
			for (const block of message.content) {
				if (block.type === "text") add(block.text);
				else if (block.type === "toolCall") add(block.id);
			}
			break;
		case "toolResult":
			add(message.toolCallId);
			add(message.content);
			break;
		default:
			// Pi may give the same prompt as a string or as one text block.
			add((typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content)
				.filter((block) => block.type !== "text" || block.text.length > 0)
				.map((block) => (block.type === "text" ? block.text : [block.mimeType, block.data])));
	}
	return hash.digest("base64");
}

/**
 * The messages that follow `seen`, or undefined when the transcript is not a continuation: it was
 * compacted or branched, another model answered in between, or there is nothing new to send.
 */
export function continuation(seen: readonly string[], messages: readonly Message[]): Message[] | undefined {
	if (seen.length === 0 || messages.length <= seen.length) return undefined;
	if (seen.some((print, index) => print !== fingerprint(messages[index]!))) return undefined;
	const added = messages.slice(seen.length);
	// Pi records an empty answer when the user aborts while a tool runs. It says nothing new.
	if (added.some((message) => message.role === "assistant" && message.content.length > 0)) return undefined;
	return added.some((message) => message.role === "user" || message.role === "toolResult") ? added : undefined;
}

/**
 * Pi's tools by a name that model APIs accept: `web.search` becomes `web_search`, or `web_search_2`
 * when Pi also has a `web_search`.
 */
export function toolsByApiName(tools: readonly Tool[]): Map<string, Tool> {
	const taken = new Set(tools.map((tool) => tool.name));
	const named = new Map<string, Tool>();
	for (const tool of tools) {
		const base = tool.name.replace(/[^a-zA-Z0-9_-]/g, "_");
		let name = base;
		if (name !== tool.name) for (let count = 2; taken.has(name); count++) name = `${base}_${count}`;
		taken.add(name);
		named.set(name, tool);
	}
	return named;
}

/** Whether the work ended, well or not, within the time. */
export function settlesWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
	return new Promise((resolve) => {
		const timer = setTimeout(() => resolve(false), ms);
		work.then(
			() => resolve(true),
			() => resolve(false),
		).finally(() => clearTimeout(timer));
	});
}
