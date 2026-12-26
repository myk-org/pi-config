/** Pi's transcript in the two forms Codex takes: input for a turn, and history for a new thread. */
import { createHash } from "node:crypto";
import { renderSystemMessageUpdate } from "@earendil-works/pi-ai";
import type { AssistantMessage, ImageContent, Message, TextContent, ToolResultMessage } from "@earendil-works/pi-ai";

export type TurnInput = { type: "text"; text: string; text_elements: [] } | { type: "image"; url: string };
export type HistoryItem = Record<string, unknown> & { type: string };

type PiContent = string | ReadonlyArray<TextContent | ImageContent>;

const imageUrl = ({ mimeType, data }: ImageContent) => `data:${mimeType};base64,${data}`;
const textInput = (text: string): TurnInput => ({ type: "text", text, text_elements: [] });

function toBlocks(content: PiContent): ReadonlyArray<TextContent | ImageContent> {
	const blocks = typeof content === "string" ? [{ type: "text" as const, text: content }] : content;
	return blocks.filter((block) => block.type === "image" || block.text.length > 0);
}

function toInput(content: PiContent): TurnInput[] {
	return toBlocks(content).map((block) => (block.type === "image" ? { type: "image", url: imageUrl(block) } : textInput(block.text)));
}

function toHistoryContent(content: PiContent): object[] {
	return toBlocks(content).map((block) =>
		block.type === "image" ? { type: "input_image", image_url: imageUrl(block) } : { type: "input_text", text: block.text });
}

/** The answer to a tool call that Codex waits for. */
export function toToolAnswer(message: ToolResultMessage | undefined): { contentItems: object[]; success: boolean } {
	if (!message) return { contentItems: [{ type: "inputText", text: "The tool returned no result." }], success: false };
	return {
		contentItems: toBlocks(message.content).map((block) =>
			block.type === "image" ? { type: "inputImage", imageUrl: imageUrl(block) } : { type: "inputText", text: block.text }),
		success: !message.isError,
	};
}

function lateResult(message: ToolResultMessage): TurnInput[] {
	const status = message.isError ? ' status="error"' : "";
	return [
		textInput(`<tool_result name="${message.toolName}"${status}>`),
		...toInput(message.content),
		textInput("</tool_result>"),
	];
}

/** User and system messages that arrive while a thread is live. */
export function updateInput(messages: readonly Message[], isWaiting: (toolCallId: string) => boolean): TurnInput[] {
	return messages.flatMap((message): TurnInput[] => {
		if (message.role === "user") return toInput(message.content);
		if (message.role === "system") {
			const text = renderSystemMessageUpdate(message);
			return text ? [textInput(`<system_update>\n${text}\n</system_update>`)] : [];
		}
		// Codex gave up waiting for this call when the user interrupted, so the result is told as text.
		return message.role === "toolResult" && !isWaiting(message.toolCallId) ? lateResult(message) : [];
	});
}

/** OpenAI accepts 64 plain characters. Ids of other providers can be longer or have a `|`. */
function callId(id: string): string {
	return /^[\w-]{1,64}$/.test(id) ? id : `call_${createHash("sha256").update(id).digest("hex").slice(0, 32)}`;
}

/** The conversation so far, and the newest prompt, for a thread that knows nothing yet. */
export function openingItems(messages: readonly Message[], apiToolName: (name: string) => string): { history: HistoryItem[]; input: TurnInput[] } {
	const conversation = messages.filter((message) => message.role !== "system");
	let split = conversation.length;
	while (split > 0 && conversation[split - 1]!.role === "user") split--;
	const earlier = conversation.slice(0, split);
	const results = new Set(earlier.flatMap((message) => (message.role === "toolResult" ? [message.toolCallId] : [])));
	const calls = new Set<string>();

	const assistantItems = (message: AssistantMessage): HistoryItem[] =>
		message.content.flatMap((block): HistoryItem[] => {
			if (block.type === "text" && block.text) return [{ type: "message", role: "assistant", content: [{ type: "output_text", text: block.text }] }];
			if (block.type !== "toolCall") return [];
			calls.add(block.id);
			const call = { type: "function_call", name: apiToolName(block.name), arguments: JSON.stringify(block.arguments), call_id: callId(block.id) };
			// OpenAI rejects a call without a result.
			return results.has(block.id) ? [call] : [call, { type: "function_call_output", call_id: call.call_id, output: "The tool returned no result." }];
		});
	const history = earlier.flatMap((message): HistoryItem[] => {
		if (message.role === "assistant") return assistantItems(message);
		const content = toHistoryContent(message.content as PiContent);
		if (message.role === "toolResult" && calls.has(message.toolCallId)) {
			return [{ type: "function_call_output", call_id: callId(message.toolCallId), output: content.length > 0 ? content : "" }];
		}
		return content.length > 0 ? [{ type: "message", role: "user", content }] : [];
	});
	const input = conversation.slice(split).flatMap((message) => (message.role === "user" ? toInput(message.content) : []));
	return { history, input };
}
