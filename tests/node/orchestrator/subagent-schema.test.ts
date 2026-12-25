import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { registerAskUser } from "../../../extensions/orchestrator/ask-user.js";
import { registerSubagentTool } from "../../../extensions/orchestrator/subagent-tool.js";
import { withSubagentChildEnv, withSupervisedComsPeerEnv } from "../helpers/subagent-env.js";

function registerTools() {
	let subagentTool: any;
	let askUserTool: any;
	const pi = {
		registerTool: (tool: any) => {
			if (tool.name === "subagent") subagentTool = tool;
			if (tool.name === "ask_user") askUserTool = tool;
		},
		on() {},
	};

	withSubagentChildEnv(undefined, () => {
		withSupervisedComsPeerEnv(undefined, () => {
			registerSubagentTool(
				pi as any,
				() => ({ id: "1" }),
				() => ({ killed: [], errors: [] }),
			);
			registerAskUser(pi as any, () => {});
		});
	});

	return { subagentTool, askUserTool };
}

describe("subagent & ask_user tool schemas (#1160)", () => {
	it("keeps the safe defaults and a short prompt", () => {
		const { subagentTool, askUserTool } = registerTools();

		assert.ok(subagentTool);
		assert.ok(askUserTool);

		// Defaults must remain intact
		const subProps = subagentTool.parameters.properties;
		assert.equal(subProps.agentScope.default, "both");
		assert.equal(subProps.confirmProjectAgents.default, true);
		assert.equal(subProps.async.default, false);
		assert.equal(subProps.fireAndForget.default, false);
		assert.equal(subProps.persistSession.default, undefined);

		// Verify trimmed prose stays compact and keeps the no-polling rule
		const subagentText = [
			subagentTool.description,
			...(subagentTool.promptGuidelines ?? []),
			...Object.values(subProps).map((p: any) => String(p.description ?? "")),
		].join("\n");
		assert.ok(subagentText.length < 1500, `Expected compact subagent schema text, got ${subagentText.length} chars`);
		assert.match(subagentText, /sleep\/poll|poll/i);

		// ask_user compact prose
		const askText = [
			askUserTool.description,
			...(askUserTool.promptGuidelines ?? []),
		].join("\n");
		assert.ok(askText.length < 300, `Expected compact ask_user text, got ${askText.length} chars`);
	});
});
