/**
 * Unit tests for #1748: coms_list project & include_explicit scoping, accurate
 * per-peer project/cwd metadata, dead-socket exclusion, cross-project welcome
 * banner wording, and aligned coms_send / coms_peers schema descriptions.
 */
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { createComsPeerRuntime, type ComsPeerRuntime, type ComsPeerStopOptions } from "../../../extensions/coms/coms-p2p.js";
import { ComsRegistry } from "../../../extensions/coms/coms-registry.js";
import { registerComs as registerComsWrapper } from "../../../extensions/coms/coms-wrapper.js";
import { resetSessionBridge } from "../../../extensions/shared/session-bridge.js";
import { withIsolatedComsEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const plainTheme: any = { fg: (_c: string, t: string) => t, bold: (t: string) => t };

describe("coms_list project & include_explicit scoping (#1748)", () => {
	const activePeers: Array<{ shutdown: () => Promise<void> }> = [];
	const comsEnvRestorers: Array<() => void> = [];

	afterEach(async () => {
		while (activePeers.length > 0) {
			try { await activePeers.pop()!.shutdown(); } catch { /* ignore */ }
		}
		for (const restore of comsEnvRestorers.splice(0).reverse()) restore();
		resetSessionBridge({ all: true });
		delete (globalThis as any).__piConfigSessionId;
	});

	async function bootPeer(opts: {
		name: string;
		sessionId: string;
		project: string;
		cwd: string;
		comsDir: string;
		explicit?: boolean;
		purpose?: string;
	}) {
		comsEnvRestorers.push(withIsolatedComsEnv(opts.comsDir));
		const tools = new Map<string, any>();
		const handlers = new Map<string, Function>();
		const messages: Array<{ msg: any; opts: any }> = [];
		const flags: Record<string, any> = {
			cname: opts.name,
			project: opts.project,
			explicit: opts.explicit ?? false,
			purpose: opts.purpose ?? "",
		};
		const pi: any = {
			registerFlag() {},
			getFlag: (n: string) => flags[n],
			registerTool: (t: any) => tools.set(t.name, t),
			registerCommand() {},
			registerShortcut() {},
			registerMessageRenderer() {},
			getAllTools: () => [...tools.values()],
			getActiveTools: () => [...tools.keys()],
			setActiveTools() {},
			on: (n: string, fn: Function) => handlers.set(n, fn),
			sendMessage: (msg: any, sendOpts: any) => messages.push({ msg, opts: sendOpts }),
			appendEntry() {},
			events: { emit() {}, on: () => () => {} },
		};
		const runtime: ComsPeerRuntime = createComsPeerRuntime(pi, {
			deferred: true,
			comsDir: opts.comsDir,
			sessionId: opts.sessionId,
			allowSubagentChild: true,
			registerSignalHandlers: false,
		});
		const ctx: any = {
			cwd: opts.cwd,
			mode: "tui",
			hasUI: false,
			model: { id: "test-model" },
			isIdle: () => true,
			ui: { notify() {}, setStatus() {}, setWidget() {}, setTheme: () => ({ success: true }), setTitle() {} },
			sessionManager: { getSessionId: () => opts.sessionId, getEntries: () => [], getBranch: () => [] },
		};
		const self = await runtime.start(ctx, { origin: "tool" });
		assert.ok(self);
		const shutdown = async (o?: ComsPeerStopOptions) => { await runtime.stop(o); };
		activePeers.push({ shutdown });
		return { self, tools, messages, runtime };
	}

	function setupWorkspace(prefix: string) {
		const root = makeTempDir(prefix);
		const comsDir = join(root, "coms");
		comsEnvRestorers.push(withIsolatedComsEnv(comsDir));
		const repoA = join(root, "repo-a");
		const repoB = join(root, "repo-b");
		const repoC = join(root, "repo-c");
		for (const dir of [repoA, repoB, repoC]) {
			mkdirSync(join(dir, ".pi"), { recursive: true });
			writeFileSync(join(dir, ".pi", "pi-config-settings.json"), JSON.stringify({ coms_dir: comsDir }));
		}
		return { root, comsDir, repoA, repoB, repoC };
	}

	it("honors default project, project=\"*\", specific project, include_explicit, dead-socket exclusion, and accurate project/cwd", async () => {
		const { comsDir, repoA, repoB, repoC } = setupWorkspace("coms-list-1748-");

		const peerSame = await bootPeer({ name: "same-worker", sessionId: "sid-same", project: "proj-a", cwd: repoA, comsDir, purpose: "local helper" });
		const peerSameExplicit = await bootPeer({ name: "same-explicit", sessionId: "sid-same-exp", project: "proj-a", cwd: repoA, comsDir, explicit: true });
		const peerOther = await bootPeer({ name: "other-worker", sessionId: "sid-other", project: "proj-b", cwd: repoB, comsDir, purpose: "remote helper" });
		const peerOtherExplicit = await bootPeer({ name: "other-explicit", sessionId: "sid-other-exp", project: "proj-b", cwd: repoB, comsDir, explicit: true });

		// Write dead-socket registry entries in both caller's project and a third project
		const reg = new ComsRegistry(comsDir);
		reg.writeEntryAtomic({
			coms_session_id: "sid-dead-local",
			name: "dead-local",
			purpose: "gone",
			model: "m",
			color: "#fff",
			pid: 999999,
			endpoint: join(comsDir, "sockets", "nonexistent-local.sock"),
			cwd: repoA,
			started_at: new Date().toISOString(),
			heartbeat_at: new Date().toISOString(),
			explicit: false,
			version: 1,
		}, "proj-a");
		reg.writeEntryAtomic({
			coms_session_id: "sid-dead-remote",
			name: "dead-remote",
			purpose: "gone",
			model: "m",
			color: "#fff",
			pid: 999998,
			endpoint: "",
			cwd: repoC,
			started_at: new Date().toISOString(),
			heartbeat_at: new Date().toISOString(),
			explicit: false,
			version: 1,
		}, "proj-c");

		const caller = await bootPeer({ name: "caller", sessionId: "sid-caller", project: "proj-a", cwd: repoA, comsDir });
		const comsList = caller.tools.get("coms_list");
		assert.ok(comsList);

		// 1. Default scope: caller's project only, excludes self, explicit peers, dead sockets, and other projects
		const defRes = await comsList.execute("c-def", {});
		assert.equal(defRes.details.project, "proj-a");
		assert.deepEqual(defRes.details.agents.map((a: any) => a.name), ["same-worker"]);
		assert.equal(defRes.details.agents[0].project, "proj-a");
		assert.equal(defRes.details.agents[0].cwd, repoA);
		assert.equal(defRes.details.agents[0].session_id, peerSame.self.sessionId);
		assert.doesNotMatch(defRes.content[0].text, /\[proj-a\]/);

		// 2. Default project + include_explicit: true reveals same-project explicit peer
		const defExpRes = await comsList.execute("c-def-exp", { include_explicit: true });
		assert.deepEqual(defExpRes.details.agents.map((a: any) => a.name), ["same-explicit", "same-worker"]);
		assert.equal(defExpRes.details.agents.find((a: any) => a.name === "same-explicit")?.session_id, peerSameExplicit.self.sessionId);

		// 3. Wildcard project: "*" lists all projects (non-explicit), shows [project], and returns actual project/cwd
		const allRes = await comsList.execute("c-all", { project: "*" });
		assert.equal(allRes.details.project, "*");
		assert.deepEqual(
			allRes.details.agents.map((a: any) => ({ name: a.name, project: a.project, cwd: a.cwd })),
			[
				{ name: "same-worker", project: "proj-a", cwd: repoA },
				{ name: "other-worker", project: "proj-b", cwd: repoB },
			],
		);
		assert.match(allRes.content[0].text, /same-worker \[proj-a\]/);
		assert.match(allRes.content[0].text, /other-worker \[proj-b\]/);
		const rendered = comsList.renderResult(allRes, { expanded: true }, plainTheme).render(160).join("\n");
		assert.match(rendered, /\[proj-a\]/);
		assert.match(rendered, /\[proj-b\]/);

		// 4. Wildcard + include_explicit: true reveals explicit peers across all projects
		const allExpRes = await comsList.execute("c-all-exp", { project: "*", include_explicit: true });
		assert.deepEqual(
			allExpRes.details.agents.map((a: any) => `${a.project}:${a.name}`),
			["proj-a:same-explicit", "proj-a:same-worker", "proj-b:other-explicit", "proj-b:other-worker"],
		);
		assert.equal(allExpRes.details.agents.find((a: any) => a.name === "other-explicit")?.session_id, peerOtherExplicit.self.sessionId);

		// 5. Specific cross-project name returns only that project's live non-explicit peers with accurate project/cwd
		const projBRes = await comsList.execute("c-proj-b", { project: "proj-b" });
		assert.equal(projBRes.details.project, "proj-b");
		assert.deepEqual(projBRes.details.agents.map((a: any) => a.name), ["other-worker"]);
		assert.equal(projBRes.details.agents[0].project, "proj-b");
		assert.equal(projBRes.details.agents[0].cwd, repoB);
		assert.equal(projBRes.details.agents[0].session_id, peerOther.self.sessionId);
		assert.match(projBRes.content[0].text, /other-worker \[proj-b\]/);

		// 6. Specific cross-project + include_explicit: true
		const projBExpRes = await comsList.execute("c-proj-b-exp", { project: "proj-b", include_explicit: true });
		assert.deepEqual(projBExpRes.details.agents.map((a: any) => a.name), ["other-explicit", "other-worker"]);

		// 7. Path traversal project name fails closed to 0 peers
		const badProjRes = await comsList.execute("c-bad", { project: "../proj-b" });
		assert.equal(badProjRes.details.agents.length, 0);

		// 8. Unlinking a live cross-project peer's socket excludes it immediately on next coms_list
		unlinkSync(peerOther.self.endpoint);
		const afterUnlink = await comsList.execute("c-after-unlink", { project: "proj-b" });
		assert.equal(afterUnlink.details.agents.length, 0);
	});

	it("clarifies same-project scope in welcome banner and aligns coms_send / coms_peers schema descriptions", async () => {
		const { comsDir, repoA, repoB } = setupWorkspace("coms-welcome-1748-");

		// Boot a peer in another project first so proj-a is empty while proj-b has a live peer
		await bootPeer({ name: "remote-peer", sessionId: "sid-remote", project: "proj-b", cwd: repoB, comsDir });
		const solo = await bootPeer({ name: "solo-peer", sessionId: "sid-solo", project: "proj-a", cwd: repoA, comsDir });

		const welcome = solo.messages.find((m) => m.msg?.customType === "coms-welcome")?.msg?.content ?? "";
		assert.match(welcome, /none in this project yet/i);
		assert.match(welcome, /coms_list\(project="\*"\)/);
		assert.match(welcome, /coms_peers\(project="\*"\)/);

		// Default coms_list in solo project gives a cross-project hint while project="*" finds remote-peer
		const soloDefault = await solo.tools.get("coms_list").execute("c-solo-def", {});
		assert.equal(soloDefault.details.agents.length, 0);
		assert.match(soloDefault.content[0].text, /project="\*"/);
		const soloAll = await solo.tools.get("coms_list").execute("c-solo-all", { project: "*" });
		assert.deepEqual(soloAll.details.agents.map((a: any) => a.name), ["remote-peer"]);

		// coms_send target description documents cross-project bare-name fallback
		const comsSend = solo.tools.get("coms_send");
		const targetDesc: string = comsSend?.parameters?.properties?.target?.description ?? "";
		assert.match(targetDesc, /this project preferred; falls back across projects/i);
		assert.match(targetDesc, /session_id \(global\)/i);

		// coms_peers description aligns with coms_send cross-project fallback and coms_list session_id
		const wrapTools = new Map<string, any>();
		const wrapPi: any = {
			registerFlag() {},
			getFlag: () => undefined,
			registerTool: (t: any) => wrapTools.set(t.name, t),
			registerCommand() {},
			registerShortcut() {},
			registerMessageRenderer() {},
			getAllTools: () => [...wrapTools.values()],
			getActiveTools: () => [...wrapTools.keys()],
			setActiveTools() {},
			on() {},
			sendMessage() {},
			appendEntry() {},
			events: { emit() {}, on: () => () => {} },
		};
		registerComsWrapper(wrapPi);
		const comsPeersDesc: string = wrapTools.get("coms_peers")?.description ?? "";
		assert.match(comsPeersDesc, /coms_send/i);
		assert.match(comsPeersDesc, /cross-project fallback/i);
		assert.match(comsPeersDesc, /session_id from coms_list/i);
	});
});
