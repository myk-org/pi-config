/**
 * Tests for coms-shared formatting helpers (queue depth, response text).
 * Run with: npx tsx --test tests/node/shared/coms-shared.test.ts
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { formatComsInboundType, sanitizeComsName, syncComsActiveTools } from "../../../extensions/coms/coms-shared.js";
import { createComsPeerRuntime } from "../../../extensions/coms/coms-p2p.js";
import { registerComs } from "../../../extensions/coms/coms-wrapper.js";
import { createWsHubClient } from "../../../extensions/shared/ws-hub-client.js";
import { startPiWsServer } from "../../../scripts/pi-ws-server.ts";
import { setComsActive, isComsActive, resetSessionBridge } from "../../../extensions/shared/session-bridge.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

describe("sanitizeComsName", () => {
	for (const [name, expected] of [
		["coder-async", "coder-async"], ["name\r\n\tinjection", "nameinjection"], ["name[bad]", "namebad"],
		["name\x00\x01\x1f\x7f\x80\x9fend", "nameend"], ["  my   agent  ", "my-agent"], ["", "?"], ["\n\r\t", "?"],
	]) {
		it(`turns ${JSON.stringify(name)} into ${expected}`, () => assert.equal(sanitizeComsName(name), expected));
	}
});

describe("formatComsInboundType", () => {
	it("sanitizes sender name with control chars", () => {
		const result = formatComsInboundType("bad\nname", "self", "/cwd");
		assert.ok(!result.includes("\n"));
		assert.equal(result, "from badname → self @ /cwd");
	});
});

describe("registerComs lifecycle, /coms-queue gating, and reload reactivation", () => {
	function makeStatefulPi() {
		const tools = new Map<string, any>();
		let activeTools: string[] = ["read", "bash"];
		const events = new Map<string, Array<(...args: any[]) => any>>();
		const commands = new Map<string, any>();
		const persisted: Array<{ key: string; data: any }> = [];
		const busListeners = new Map<string, Array<(data: unknown) => void>>();
		const emittedBus: Array<{ channel: string; data: unknown }> = [];
		const pi = {
			tools,
			commands,
			persisted,
			busListeners,
			emittedBus,
			events: {
				emit: (channel: string, data: unknown) => {
					emittedBus.push({ channel, data });
					for (const fn of [...(busListeners.get(channel) ?? [])]) fn(data);
				},
				on: (channel: string, fn: (data: unknown) => void) => {
					const list = busListeners.get(channel) ?? [];
					list.push(fn);
					busListeners.set(channel, list);
					return () => {
						const cur = busListeners.get(channel);
						if (!cur) return;
						const idx = cur.indexOf(fn);
						if (idx >= 0) cur.splice(idx, 1);
					};
				},
			},
			registerCommand: (name: string, def: any) => { commands.set(name, def); },
			registerTool: (tool: any) => {
				tools.set(tool.name, tool);
				if (tool.defaultActive !== false && !activeTools.includes(tool.name)) {
					activeTools.push(tool.name);
				}
			},
			registerFlag: () => {},
			registerShortcut: () => {},
			registerMessageRenderer: () => {},
			getFlag: () => undefined,
			getAllTools: () => [...tools.values()],
			getActiveTools: () => [...activeTools],
			setActiveTools: (names: string[]) => { activeTools = [...names]; },
			on: (event: string, handler: any) => {
				const list = events.get(event) ?? [];
				list.push(handler);
				events.set(event, list);
			},
			appendEntry: (key: string, data: any) => {
				persisted.push({ key, data });
			},
			sendMessage: () => {},
		};
		return { pi, tools, events, commands, persisted, busListeners, emittedBus, getActive: () => [...activeTools] };
	}

	it("isolates comsActive reload reactivation per session", async () => {
		resetSessionBridge({ all: true });
		const tmpRoot = makeTempDir("coms-reload-iso-");
		const comsDir = path.join(tmpRoot, "coms");
		const wsServer = await startPiWsServer({ port: 0, lockfilePath: null, comsQueuePath: null });
		const wsHubUrl = `ws://127.0.0.1:${wsServer.port}/ws/peer`;
		const { pi, events } = makeStatefulPi();
		const registered = registerComs(pi as any, {
			comsDir,
			wsHubUrl,
			sessionId: "sess-coms-a",
			allowSubagentChild: true,
			registerSignalHandlers: false,
		});
		try {
			const ctxA = {
				cwd: tmpRoot,
				hasUI: false,
				ui: { notify: () => {}, setStatus: () => {}, setWidget: () => {} },
				sessionManager: {
					getSessionId: () => "sess-coms-a",
					getEntries: () => [
						{
							type: "custom",
							customType: "coms-state",
							data: { active: true, flags: { cname: "iso-peer", project: "iso-proj" }, extra: {} },
						},
					],
				},
			};
			await (events.get("session_start") ?? [])[0]({ reason: "reload" }, ctxA);
			assert.equal(isComsActive("sess-coms-a"), true);
			assert.equal(isComsActive("sess-coms-b"), false);

			await (events.get("session_shutdown") ?? [])[0]({}, ctxA);
			assert.equal(isComsActive("sess-coms-a"), false);
		} finally {
			await registered.runtime.stop();
			await wsServer.stop();
			resetSessionBridge({ all: true });
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("clears persisted active state when reload reactivation fails", async () => {
		resetSessionBridge({ all: true });
		setComsActive(true, "reload-fail-sess");
		const tmpRoot = makeTempDir("coms-reload-fail-");
		// Place a regular file where comsDir is expected so ensureProjectDirs throws/fails.
		const blockedComsDir = path.join(tmpRoot, "not-a-dir");
		fs.writeFileSync(blockedComsDir, "blocker");
		const { pi, events, persisted, getActive } = makeStatefulPi();
		const registered = registerComs(pi as any, {
			comsDir: blockedComsDir,
			sessionId: "reload-fail-sess",
			allowSubagentChild: true,
			registerSignalHandlers: false,
		});
		try {
			syncComsActiveTools(pi as any, new Set(["coms_send", "coms_stop"]), true);
			const startHandlers = events.get("session_start") ?? [];
			await startHandlers[0](
				{ reason: "reload" },
				{
					cwd: tmpRoot,
					hasUI: false,
					ui: { notify: () => {} },
					sessionManager: {
						getSessionId: () => "reload-fail-sess",
						getEntries: () => [
							{
								type: "custom",
								customType: "coms-state",
								data: { active: true, flags: { cname: "fail-peer", project: "fail-proj" }, extra: {} },
							},
						],
					},
				},
			);
			assert.equal(isComsActive("reload-fail-sess"), false);
			assert.equal(registered.runtime.isActive(), false);
			assert.equal(getActive().includes("coms_send"), false);
			assert.equal(getActive().includes("coms_stop"), false);
			assert.ok(persisted.some((p) => p.key === "coms-state" && p.data?.active === false));
		} finally {
			await registered.runtime.stop();
			resetSessionBridge({ all: true });
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});
});

describe("defaultActive gating for COMS tools (#1158)", () => {
	function makeStatefulPi() {
		const tools = new Map<string, any>();
		let activeTools: string[] = ["read", "bash"];
		const events = new Map<string, Array<(...args: any[]) => any>>();
		const commands = new Map<string, any>();
		const pi = {
			tools,
			commands,
			events: {
				emit: () => {},
				on: () => () => {},
			},
			registerCommand: (name: string, def: any) => { commands.set(name, def); },
			registerTool: (tool: any) => {
				tools.set(tool.name, tool);
				if (tool.defaultActive !== false && !activeTools.includes(tool.name)) {
					activeTools.push(tool.name);
				}
			},
			registerFlag: () => {},
			registerShortcut: () => {},
			registerMessageRenderer: () => {},
			getFlag: () => undefined,
			getAllTools: () => [...tools.values()],
			getActiveTools: () => [...activeTools],
			setActiveTools: (names: string[]) => { activeTools = [...names]; },
			on: (event: string, handler: any) => {
				const list = events.get(event) ?? [];
				list.push(handler);
				events.set(event, list);
			},
			appendEntry: () => {},
		};
		return { pi, tools, events, commands, getActive: () => [...activeTools] };
	}

	it("blocks execution of inactive deferred peer runtime tools", async () => {
		const { pi, tools } = makeStatefulPi();
		createComsPeerRuntime(pi as any, {
			deferred: true,
			inactiveMessage: "inactive",
			allowSubagentChild: true,
			registerSignalHandlers: false,
		});

		const res = await tools.get("coms_send").execute("id1", { target: "nobody", prompt: "hi" });
		assert.equal(res.content[0].text, "inactive");
	});

	it("kills supervised peers across all projects when X is pressed in all-projects scope", async () => {
		const tmpRoot = makeTempDir("coms-killall-scope-");
		const comsDir = path.join(tmpRoot, "coms");
		const workspace = path.join(tmpRoot, "workspace");
		fs.mkdirSync(workspace, { recursive: true });
		const ownProj = workspace.replace(/^[\\/]+/, "").replace(/[\\/]+/g, "__");

		const wsServer = await startPiWsServer({ port: 0, lockfilePath: null, comsQueuePath: null });
		const wsUrl = `ws://127.0.0.1:${wsServer.port}/ws/peer`;
		const peerClients: ReturnType<typeof createWsHubClient>[] = [];

		const seedPeer = async (name: string, project: string, pid: number) => {
			const sid = `sess-${name}`;
			const client = createWsHubClient({
				url: wsUrl,
				hello: { sessionId: sid, project, cwd: workspace, cname: name, capabilities: ["session", "coms"] },
				reconnect: false,
			});
			peerClients.push(client);
			const welcomed = new Promise<void>((resolve) => { client.onWelcome(() => resolve()); });
			client.connect();
			await welcomed;
			await client.rpc("coms", "register", {
				coms_session_id: sid,
				name,
				project,
				purpose: "",
				model: "m",
				color: "#fff",
				pid,
				endpoint: `ws-hub://${sid}`,
				cwd: workspace,
				started_at: new Date().toISOString(),
				explicit: false,
			});
			await client.rpc("coms", "supervision.upsert", {
				record: {
					cname: name,
					project,
					pid,
					childPid: pid,
				},
			});
		};

		const { pi, commands, events } = makeStatefulPi();
		registerComs(pi as any, { comsDir, wsHubUrl: wsUrl, allowSubagentChild: true, registerSignalHandlers: false });
		const killedPids: number[] = [];
		const origKill = process.kill;
		(process as any).kill = (pid: number, sig?: string | number) => {
			if (sig === 0) return true;
			killedPids.push(pid);
			return true;
		};
		try {
			await seedPeer("local-worker", ownProj, 999991);
			await seedPeer("other-worker", "other-project", 999992);
			const sessionCtx: any = {
				cwd: workspace,
				hasUI: true,
				sessionManager: { getSessionId: () => "killall-sess", getEntries: () => [] },
				ui: {
					notify: () => {},
					custom: async (factory: any) =>
						await new Promise((resolve) => {
							const fakeTui = { terminal: { rows: 24 }, requestRender: () => {} };
							const fakeTheme = { fg: (_c: string, s: string) => s, bold: (s: string) => s };
							const comp = factory(fakeTui, fakeTheme, { matches: () => false }, (v: any) => resolve(v));
							comp.handleInput("f"); // toggle to all projects
							comp.handleInput("X"); // kill all in all-projects scope
							comp.handleInput("\x1b");
							comp.dispose?.();
						}),
				},
			};
			for (const fn of events.get("session_start") ?? []) await fn({ reason: "startup" }, sessionCtx);
			await commands.get("coms").handler("", sessionCtx);
			assert.deepEqual(killedPids.sort(), [999991, 999992], "X in all-projects view signals both own and other project supervised peers");
		} finally {
			process.kill = origKill;
			for (const fn of events.get("session_shutdown") ?? []) await fn({}, {});
			for (const c of peerClients) c.close();
			await wsServer.stop();
		}
	});
});
