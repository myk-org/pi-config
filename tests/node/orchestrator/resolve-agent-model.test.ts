/**
 * resolveAgentModelProvider — priority chain for agent model/provider.
 *
 * Isolates settings via setGlobalSettingsPath so tests ignore real ~/.pi/.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import {
	clearSettingsCache,
	setGlobalSettingsPath,
} from "../../../extensions/orchestrator/project-settings.js";
import { resolveAgentModelProvider } from "../../../extensions/orchestrator/resolve-agent-model.js";
import { makeTempDir } from "../helpers/temp-dirs.js";


describe("resolveAgentModelProvider", () => {
	let tmp: string;
	let globalTmp: string;

	beforeEach(() => {
		clearSettingsCache();
		tmp = makeTempDir("pi-resolve-agent-model-");
		globalTmp = makeTempDir("pi-resolve-agent-model-global-");
		setGlobalSettingsPath(join(globalTmp, "pi-config-settings.json"));
	});

	afterEach(() => {
		setGlobalSettingsPath(null);
		clearSettingsCache();
		rmSync(tmp, { recursive: true, force: true });
		rmSync(globalTmp, { recursive: true, force: true });
	});

	function writeSettings(data: Record<string, unknown>): void {
		mkdirSync(join(tmp, ".pi"), { recursive: true });
		writeFileSync(join(tmp, ".pi", "pi-config-settings.json"), JSON.stringify(data));
		clearSettingsCache();
	}

	it("resolves model and provider separately: explicit, override, frontmatter, parent", () => {
		const both = { model: "override-model", provider: "override-provider" };
		const frontmatter = { model: "fm-model", provider: "fm-provider" };
		const cases: Array<[Record<string, unknown>, { model?: string } | undefined, { model: string; provider: string }]> = [
			[both, undefined, { model: "override-model", provider: "override-provider" }],
			[{ ...both, model: null }, undefined, { model: "parent-model", provider: "override-provider" }],
			[{ model: "override-model" }, undefined, { model: "override-model", provider: "fm-provider" }],
			[both, { model: "explicit-model" }, { model: "explicit-model", provider: "override-provider" }],
		];
		for (const [worker, explicit, expected] of cases) {
			writeSettings({ agent_provider: "global-provider", agent_model: "global-model", agent_overrides: { worker } });
			assert.deepEqual(resolveAgentModelProvider("worker", frontmatter, "parent-model", "parent-provider", tmp, explicit), expected);
		}
	});
});
