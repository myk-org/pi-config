import type { AgentConfig } from "./agents.js";

/** What a caller sees when it names an agent that does not exist or that it may not start. */
export function unknownAgentMessage(name: string, agents: readonly AgentConfig[]): string {
	const available = agents.filter((agent) => !agent.internal).map((agent) => `"${agent.name}"`).join(", ") || "none";
	const hint = name === "worker"
		? ` There is no general-purpose agent. Do the work yourself, use the specialist that comes closest, "scout" to read a lot, or background_command to run or wait for a command.`
		: "";
	return `Unknown agent: "${name}".${hint} Available: ${available}.`;
}
