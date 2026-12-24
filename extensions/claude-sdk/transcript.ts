/** Turning Pi's transcript into what a Claude session needs next. */
import { createHash } from "node:crypto";
import { renderSystemMessageUpdate } from "@earendil-works/pi-ai";
import type { AssistantMessage, Message, ToolResultMessage } from "@earendil-works/pi-ai";

export type PromptBlock =
	| { type: "text"; text: string }
	| { type: "image"; source: { type: "base64"; media_type: "image/jpeg" | "image/png" | "image/gif" | "image/webp"; data: string } };

type PiContent = Exclude<Extract<Message, { role: "user" }>["content"], string>;

export function toBlocks(content: string | PiContent): PromptBlock[] {
	if (typeof content === "string") return content.length > 0 ? [{ type: "text", text: content }] : [];
	return content.flatMap((block): PromptBlock[] => {
		if (block.type === "image") {
			const media_type = block.mimeType as Extract<PromptBlock, { type: "image" }>["source"]["media_type"];
			return [{ type: "image", source: { type: "base64", media_type, data: block.data } }];
		}
		return block.text.length > 0 ? [{ type: "text", text: block.text }] : [];
	});
}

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
			add(toBlocks(message.content));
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

function toolResultBlocks(message: ToolResultMessage): PromptBlock[] {
	const status = message.isError ? ' status="error"' : "";
	return [
		{ type: "text", text: `<tool_result id="${message.toolCallId}" name="${message.toolName}"${status}>` },
		...toBlocks(message.content),
		{ type: "text", text: "</tool_result>" },
	];
}

function assistantBlocks(message: AssistantMessage): PromptBlock[] {
	const parts = message.content.flatMap((block) => {
		if (block.type === "text") return [block.text];
		if (block.type !== "toolCall") return [];
		return [`<tool_call id="${block.id}" name="${block.name}">${JSON.stringify(block.arguments)}</tool_call>`];
	});
	return parts.length === 0 ? [] : [{ type: "text", text: `<assistant>\n${parts.join("\n")}\n</assistant>` }];
}

/** Joins neighbouring text blocks, so a long history is a few blocks and not thousands. */
function mergeText(blocks: readonly PromptBlock[]): PromptBlock[] {
	const merged: PromptBlock[] = [];
	for (const block of blocks) {
		const last = merged.at(-1);
		if (block.type === "text" && last?.type === "text") merged[merged.length - 1] = { type: "text", text: `${last.text}\n${block.text}` };
		else merged.push(block);
	}
	return merged;
}

/** User and system messages that arrive while a session is live. */
export function updateBlocks(messages: readonly Message[], isWaiting: (toolCallId: string) => boolean): PromptBlock[] {
	return mergeText(
		messages.flatMap((message): PromptBlock[] => {
			if (message.role === "user") return toBlocks(message.content);
			if (message.role === "system") {
				const text = renderSystemMessageUpdate(message);
				return text ? [{ type: "text", text: `<system_update>\n${text}\n</system_update>` }] : [];
			}
			// Claude gave up waiting for this call when the user interrupted, so the result is told as text.
			return message.role === "toolResult" && !isWaiting(message.toolCallId) ? toolResultBlocks(message) : [];
		}),
	);
}

/**
 * The first prompt of a new session. The Agent SDK only accepts user messages, so what was said
 * before is given as a transcript in front of the newest message.
 */
export function openingBlocks(messages: readonly Message[]): PromptBlock[] {
	const conversation = messages.filter((message) => message.role !== "system");
	let split = conversation.length;
	while (split > 0 && conversation[split - 1]!.role === "user") split--;
	const newest = conversation.slice(split).flatMap((message) => (message.role === "user" ? toBlocks(message.content) : []));
	const earlier = conversation.slice(0, split).flatMap((message): PromptBlock[] => {
		if (message.role === "assistant") return assistantBlocks(message);
		if (message.role === "toolResult") return toolResultBlocks(message);
		if (message.role !== "user") return [];
		return [{ type: "text", text: "<user>" }, ...toBlocks(message.content), { type: "text", text: "</user>" }];
	});
	if (earlier.length === 0) return mergeText(newest);
	const request =
		newest.length > 0
			? newest
			: [{ type: "text" as const, text: "Continue from where the conversation stopped." }];
	return mergeText([
		{
			type: "text",
			text: "This conversation started earlier. What was said and done so far is below, for context. Call tools the normal way, not by writing these tags.\n<conversation_history>",
		},
		...earlier,
		{ type: "text", text: "</conversation_history>\n" },
		...request,
	]);
}
