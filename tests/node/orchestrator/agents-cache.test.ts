import assert from "node:assert/strict";
import { chmodSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { clearAgentsCache, discoverAgentByName, discoverAgents } from "../../../extensions/orchestrator/agents.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const tempDirs: string[] = [];

afterEach(() => {
	clearAgentsCache();
	for (const d of tempDirs.splice(0)) {
		rmSync(d, { recursive: true, force: true });
	}
});

function writeAgentFile(dir: string, filename: string, name: string, description: string, body: string) {
	writeFileSync(
		join(dir, filename),
		`---\nname: ${name}\ndescription: ${description}\ntools: read, bash\n---\n\n${body}\n`,
		"utf-8",
	);
}

describe("discoverAgents cache (#1208)", () => {

	it("does not cache an incomplete directory when an agent file is unreadable and recovers after chmod", () => {
		if (process.getuid?.() === 0) return;
		const root = makeTempDir("agents-cache-perm-");
		tempDirs.push(root);
		const agentsDir = join(root, ".pi", "agents");
		mkdirSync(agentsDir, { recursive: true });
		const hiddenFile = join(agentsDir, "locked.md");
		writeAgentFile(agentsDir, "locked.md", "locked-agent", "Locked agent", "Locked prompt");
		chmodSync(hiddenFile, 0o000);

		try {
			clearAgentsCache();
			const first = discoverAgents(root, "project");
			assert.equal(first.agents.some((a) => a.name === "locked-agent"), false);

			chmodSync(hiddenFile, 0o644);
			const second = discoverAgents(root, "project");
			assert.equal(second.agents.some((a) => a.name === "locked-agent"), true);
		} finally {
			try { chmodSync(hiddenFile, 0o644); } catch {}
		}
	});
});

describe("agent {{INCLUDE:...}} resolution (#1261)", () => {

	it("invalidates cache when a partial symlink is retargeted to a file with identical size and mtime", () => {
		const root = makeTempDir("agents-include-symlink-");
		tempDirs.push(root);
		const agentsDir = join(root, ".pi", "agents");
		const partialsDir = join(agentsDir, "_partials");
		mkdirSync(partialsDir, { recursive: true });
		const targetA = join(partialsDir, "target-a.md");
		const targetB = join(partialsDir, "target-b.md");
		const fixedTime = new Date(Date.now() - 10_000);
		writeFileSync(targetA, "RULE_ALPHA", "utf-8");
		writeFileSync(targetB, "RULE_BRAVO", "utf-8");
		utimesSync(targetA, fixedTime, fixedTime);
		utimesSync(targetB, fixedTime, fixedTime);
		const linkPath = join(partialsDir, "active.md");
		symlinkSync(targetA, linkPath);
		writeAgentFile(agentsDir, "reviewer.md", "symlink-reviewer", "Symlink reviewer", "{{INCLUDE:_partials/active.md}}");

		clearAgentsCache();
		const first = discoverAgents(root, "project");
		assert.match(first.agents.find((a) => a.name === "symlink-reviewer")?.systemPrompt ?? "", /RULE_ALPHA/);

		rmSync(linkPath);
		symlinkSync(targetB, linkPath);
		const second = discoverAgents(root, "project");
		const secondPrompt = second.agents.find((a) => a.name === "symlink-reviewer")?.systemPrompt ?? "";
		assert.match(secondPrompt, /RULE_BRAVO/);
		assert.doesNotMatch(secondPrompt, /RULE_ALPHA/);
	});

	it("rejects path traversal in {{INCLUDE:...}} without throwing", () => {
		const root = makeTempDir("agents-include-traversal-");
		tempDirs.push(root);
		const agentsDir = join(root, ".pi", "agents");
		mkdirSync(agentsDir, { recursive: true });
		writeFileSync(join(root, "secret.md"), "SECRET", "utf-8");
		writeAgentFile(agentsDir, "bad.md", "bad-traversal", "Bad traversal", "{{INCLUDE:../../secret.md}}");

		clearAgentsCache();
		const res = discoverAgents(root, "project");
		const agent = res.agents.find((a) => a.name === "bad-traversal");
		assert.ok(agent);
		assert.doesNotMatch(agent.systemPrompt, /SECRET/);
		assert.match(agent.systemPrompt, /\{\{INCLUDE:\.\.\/\.\.\/secret\.md\}\}/);
	});

	it("rejects absolute paths in {{INCLUDE:...}} without throwing", () => {
		const root = makeTempDir("agents-include-abs-");
		tempDirs.push(root);
		const agentsDir = join(root, ".pi", "agents");
		mkdirSync(agentsDir, { recursive: true });
		writeAgentFile(agentsDir, "bad.md", "bad-abs", "Bad absolute path", "{{INCLUDE:/etc/passwd}}");

		clearAgentsCache();
		const res = discoverAgents(root, "project");
		const agent = res.agents.find((a) => a.name === "bad-abs");
		assert.ok(agent);
		assert.match(agent.systemPrompt, /\{\{INCLUDE:\/etc\/passwd\}\}/);
	});

	it("rejects cyclic {{INCLUDE:...}} references without throwing", () => {
		const root = makeTempDir("agents-include-cycle-");
		tempDirs.push(root);
		const agentsDir = join(root, ".pi", "agents");
		const partialsDir = join(agentsDir, "_partials");
		mkdirSync(partialsDir, { recursive: true });
		writeFileSync(join(partialsDir, "a.md"), "A {{INCLUDE:_partials/b.md}}", "utf-8");
		writeFileSync(join(partialsDir, "b.md"), "B {{INCLUDE:_partials/a.md}}", "utf-8");
		writeAgentFile(agentsDir, "bad.md", "bad-cycle", "Bad cycle", "{{INCLUDE:_partials/a.md}}");

		clearAgentsCache();
		const res = discoverAgents(root, "project");
		const agent = res.agents.find((a) => a.name === "bad-cycle");
		assert.ok(agent);
		assert.match(agent.systemPrompt, /\{\{INCLUDE:_partials\/a\.md\}\}/);
	});
});

describe("package cache & discoverAgentByName (#1292)", () => {

	it("discoverAgentByName prefers project override over package agent", () => {
		const root = makeTempDir("agents-byname-override-");
		tempDirs.push(root);
		const dir = join(root, ".pi", "agents");
		mkdirSync(dir, { recursive: true });
		writeAgentFile(dir, "scout.md", "scout", "Project scout override", "Custom project body");

		clearAgentsCache();
		const override = discoverAgentByName(root, "both", "scout");
		assert.equal(override.agent?.source, "project");
		assert.equal(override.agent?.description, "Project scout override");
		assert.equal(override.projectAgentsDir, dir);

		const pkgOnly = discoverAgentByName(root, "user", "scout");
		assert.equal(pkgOnly.agent?.source, "package");
	});
});
