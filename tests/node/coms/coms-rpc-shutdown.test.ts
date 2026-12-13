/**
 * Unit tests for #1488: authenticated graceful in-process supervised COMS RPC peer shutdown
 * using `ctx.shutdown()` before external `SIGTERM` / `SIGKILL` escalation.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { after, afterEach, describe, it } from "node:test";

import {
	createComsPeerRuntime,
	isAuthorizedShutdownToken,
	isSupervisedRpcShutdownCtx,
	type ComsPeerRuntime,
} from "../../../extensions/coms/coms-p2p.js";
import { requestPeerShutdown } from "../../../extensions/coms/coms-shutdown-client.mjs";
import { resetSessionBridge } from "../../../extensions/shared/session-bridge.js";
import { buildPeerContainerName } from "../../../scripts/podman-peer-image.mjs";
import { isolatedChildEnv, isolatedGitEnv, withIsolatedComsEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const SUPERVISOR_SCRIPT = join(process.cwd(), "scripts", "coms-peer-supervisor.mjs");

const activeRuntimes: ComsPeerRuntime[] = [];
const spawnedChildren: ChildProcess[] = [];
const tempDirs: string[] = [];
const comsEnvRestorers: Array<() => void> = [];

function createTmp(prefix: string): string {
	const dir = makeTempDir(prefix);
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (activeRuntimes.length > 0) {
		try { await activeRuntimes.pop()!.stop({ reason: "test_cleanup" }); } catch { /* ignore */ }
	}
	while (comsEnvRestorers.length > 0) comsEnvRestorers.pop()!();
	resetSessionBridge({ all: true });
	delete (globalThis as any).__piConfigSessionId;
});

after(() => {
	for (const child of spawnedChildren) { try { child.kill("SIGKILL"); } catch { /* ignore */ } }
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

async function waitFor(predicate: () => boolean, timeoutMs = 8_000): Promise<boolean> {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		if (predicate()) return true;
		await new Promise((r) => setTimeout(r, 25));
	}
	return false;
}

function withPeerEnv<T>(overrides: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
	const saved: Record<string, string | undefined> = {};
	for (const [key, value] of Object.entries(overrides)) {
		saved[key] = process.env[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	return fn().finally(() => {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
}

function initTempGitRepo(repoDir: string): void {
	const env = isolatedGitEnv();
	execFileSync("git", ["init", "-q"], { cwd: repoDir, env });
	execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, env });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, env });
	writeFileSync(join(repoDir, "README.md"), "hi\n");
	execFileSync("git", ["add", "README.md"], { cwd: repoDir, env });
	execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir, env });
}

async function bootRuntime(opts: {
	name: string;
	project: string;
	sessionId: string;
	piSessionId?: string;
	mode: "rpc" | "tui";
	isIdle?: () => boolean;
	onShutdown?: () => void;
}) {
	const workspace = createTmp("rpc-");
	const comsDir = join(workspace, "c");
	mkdirSync(join(workspace, ".pi"), { recursive: true });
	writeFileSync(join(workspace, ".pi", "pi-config-settings.json"), JSON.stringify({ coms_dir: comsDir }));
	comsEnvRestorers.push(withIsolatedComsEnv(comsDir));

	const handlers = new Map<string, Function[]>();
	const flags: Record<string, unknown> = { cname: opts.name, project: opts.project };
	let shutdownCalls = 0;

	const pi: any = {
		registerFlag() {},
		getFlag: (n: string) => flags[n],
		registerTool() {}, registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {},
		getAllTools: () => [], getActiveTools: () => [], setActiveTools() {}, sendMessage() {}, appendEntry() {},
		on(name: string, fn: Function) { handlers.set(name, [...(handlers.get(name) ?? []), fn]); },
		events: { emit() {}, on: () => () => {} },
	};

	const ctx: any = {
		cwd: workspace, mode: opts.mode, hasUI: opts.mode === "tui", model: { id: "test-model" },
		isIdle: opts.isIdle ?? (() => true),
		shutdown: () => {
			shutdownCalls++;
			opts.onShutdown?.();
			for (const fn of handlers.get("session_shutdown") ?? []) void fn({ reason: "shutdown" }, ctx);
		},
		ui: { notify() {}, setStatus() {}, setWidget() {}, setTheme: () => ({ success: true }), setTitle() {} },
		sessionManager: { getSessionId: () => opts.piSessionId ?? opts.sessionId, getEntries: () => [], getBranch: () => [] },
	};

	const runtime = createComsPeerRuntime(pi, { deferred: true, comsDir, sessionId: opts.sessionId, allowSubagentChild: true, registerSignalHandlers: false });
	activeRuntimes.push(runtime);
	const self = await runtime.start(ctx, { flags: { cname: opts.name, project: opts.project }, origin: "cli" });
	assert.ok(self, "peer runtime must start");

	return { comsDir, runtime, self, registryFile: join(comsDir, "projects", opts.project, "agents", `${opts.sessionId}.json`), getShutdownCalls: () => shutdownCalls };
}

function makeRpcStubHarness(opts: { exitOnShutdown: boolean; ignoreSigterm?: boolean; piSessionId?: string }) {
	const root = createTmp("sup-rpc-");
	const home = join(root, "h"), bin = join(root, "b"), coms = join(root, "c");
	const readyFile = join(root, "ready"), sigtermMarker = join(root, "saw-sigterm");
	const shutdownMarker = join(root, "saw-rpc-shutdown"), tokenMismatchMarker = join(root, "token-mismatch");
	const agentsDir = join(coms, "projects", "proj", "agents"), socketsDir = join(coms, "sockets");
	const registryFile = join(agentsDir, "stub-sid.json"), socketPath = join(socketsDir, "stub-sid.sock");
	for (const d of [home, bin, agentsDir, socketsDir]) mkdirSync(d, { recursive: true });

	const stubScript = join(root, "stub-pi.mjs");
	writeFileSync(
		stubScript,
		`import fs from "node:fs"; import net from "node:net";
const expectedToken = process.env.PI_COMS_SHUTDOWN_TOKEN || "";
process.on("SIGTERM", () => { fs.writeFileSync(${JSON.stringify(sigtermMarker)}, "1"); if (!${JSON.stringify(Boolean(opts.ignoreSigterm))}) process.exit(143); });
const server = net.createServer((sock) => {
  let buf = "";
  sock.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    const nl = buf.indexOf("\\n");
    if (nl < 0) return;
    const msg = JSON.parse(buf.slice(0, nl));
    if (msg.type === "shutdown") {
      if (!expectedToken || msg.shutdown_token !== expectedToken) {
        fs.writeFileSync(${JSON.stringify(tokenMismatchMarker)}, "1");
        sock.end(JSON.stringify({ type: "nack", msg_id: msg.msg_id, error: "unauthorized shutdown" }) + "\\n");
        return;
      }
      fs.writeFileSync(${JSON.stringify(shutdownMarker)}, "1");
      sock.end(JSON.stringify({ type: "ack", msg_id: msg.msg_id, busy: ${JSON.stringify(!opts.exitOnShutdown)} }) + "\\n", () => {
        if (${JSON.stringify(opts.exitOnShutdown)}) {
          try { fs.unlinkSync(${JSON.stringify(registryFile)}); } catch {}
          server.close(() => { try { fs.unlinkSync(${JSON.stringify(socketPath)}); } catch {} process.exit(0); });
        }
      });
    }
  });
});
server.listen(${JSON.stringify(socketPath)}, () => {
  fs.writeFileSync(${JSON.stringify(registryFile)}, JSON.stringify({ coms_session_id: "stub-sid", name: "peer1", pid: process.pid, endpoint: ${JSON.stringify(socketPath)}, pi_session_id: ${JSON.stringify(opts.piSessionId ?? "pi-sess-1")}, instance_id: process.env.PI_COMS_INSTANCE_ID || "" }));
  fs.writeFileSync(${JSON.stringify(readyFile)}, "1");
});
setInterval(() => {}, 1000);
`,
	);
	writeFileSync(join(bin, "pi"), `#!/bin/sh\nexec "${process.execPath}" "${stubScript}" "$@"\n`);
	chmodSync(join(bin, "pi"), 0o755);
	return { root, home, bin, coms, readyFile, sigtermMarker, shutdownMarker, tokenMismatchMarker, registryFile, socketPath };
}

function spawnSupervisor(
	args: string[],
	home: string,
	coms: string,
	bin: string,
	timeoutMs: number,
	opts: { nodeArgs?: string[]; extraEnv?: Record<string, string> } = {},
): ChildProcess {
	const child = spawn(process.execPath, [...(opts.nodeArgs ?? []), SUPERVISOR_SCRIPT, ...args], {
		env: isolatedChildEnv(home, {
			PI_COMS_DIR: coms,
			PATH: `${bin}:${process.env.PATH}`,
			PI_COMS_STOP_TIMEOUT_MS: String(timeoutMs),
			...(opts.extraEnv ?? {}),
		}),
		stdio: "ignore",
	});
	spawnedChildren.push(child);
	return child;
}

async function waitForExitWithTimeout(
	child: ChildProcess,
	timeoutMs = 8_000,
): Promise<{ code: number | null; signal: NodeJS.Signals | null; timedOut: boolean }> {
	return await new Promise((resolve) => {
		if (child.exitCode !== null || child.signalCode !== null) {
			resolve({ code: child.exitCode, signal: child.signalCode, timedOut: false });
			return;
		}
		const timer = setTimeout(() => {
			try { child.kill("SIGKILL"); } catch { /* already gone */ }
			resolve({ code: child.exitCode, signal: child.signalCode, timedOut: true });
		}, timeoutMs);
		child.once("exit", (code, signal) => {
			clearTimeout(timer);
			resolve({ code, signal, timedOut: false });
		});
	});
}

function writeFirstStateWriteSigtermProbe(dir: string): string {
	const probePath = join(dir, "sigterm-on-first-state-write.mjs");
	writeFileSync(
		probePath,
		`import fs from "node:fs";
const targetPath = process.env.PI_TEST_STATE_PATH || "";
const probeOut = process.env.PI_TEST_PROBE_OUT || "";
let fired = false;
const origWriteFileSync = fs.writeFileSync.bind(fs);
fs.writeFileSync = function patchedWriteFileSync(filePath, ...rest) {
  const res = origWriteFileSync(filePath, ...rest);
  if (!fired && targetPath && String(filePath) === targetPath) {
    fired = true;
    if (probeOut) {
      origWriteFileSync(probeOut, JSON.stringify({
        sigtermListeners: process.listenerCount("SIGTERM"),
        sigintListeners: process.listenerCount("SIGINT"),
        sighupListeners: process.listenerCount("SIGHUP"),
      }));
    }
    process.kill(process.pid, "SIGTERM");
  }
  return res;
};
`,
	);
	return probePath;
}

function writeFakePodman(
	binDir: string,
	logPath: string,
	cid: string,
	opts: {
		envCapture?: string;
		waitRelease?: string;
		inspectMarker?: string;
		inspectSleepSec?: number;
		inspectFailCount?: number;
		inspectCounterFile?: string;
	} = {},
): void {
	const captureLine = opts.envCapture
		? `printf '{"instanceId":"%s","shutdownToken":"%s"}' "$PI_COMS_INSTANCE_ID" "$PI_COMS_SHUTDOWN_TOKEN" > "${opts.envCapture}"; `
		: "";
	let inspectBlock = `echo "${process.pid}"`;
	if (opts.inspectSleepSec) {
		inspectBlock = `${opts.inspectMarker ? `touch "${opts.inspectMarker}"; ` : ""}exec sleep ${opts.inspectSleepSec}`;
	} else if (opts.inspectFailCount && opts.inspectCounterFile) {
		inspectBlock = `n=0; [ -f "${opts.inspectCounterFile}" ] && n=$(cat "${opts.inspectCounterFile}"); n=$((n + 1)); echo "$n" > "${opts.inspectCounterFile}"; if [ "$n" -le ${opts.inspectFailCount} ]; then exit 1; fi; echo "${process.pid}"`;
	}
	const stopReleaseLine = opts.waitRelease
		? `if [ "$1" = "stop" ] || [ "$1" = "rm" ]; then case "$*" in *"${cid}"*) [ -f "${opts.waitRelease}" ] || echo 0 > "${opts.waitRelease}" ;; esac; exit 0; fi\n`
		: "";
	const waitBlock = opts.waitRelease
		? `i=0; while [ ! -f "${opts.waitRelease}" ] && [ -d "$(dirname "${opts.waitRelease}")" ] && kill -0 "$PPID" 2>/dev/null && [ "$i" -lt 300 ]; do sleep 0.05; i=$((i + 1)); done; [ -f "${opts.waitRelease}" ] && cat "${opts.waitRelease}"`
		: "exec sleep 30";
	writeFileSync(
		join(binDir, "podman"),
		`#!/usr/bin/env bash
echo "$@" >> "${logPath}"
if [ "$1" = "run" ]; then ${captureLine}echo "${cid}"; exit 0; fi
if [ "$1" = "inspect" ]; then ${inspectBlock}; exit 0; fi
${stopReleaseLine}if [ "$1" = "wait" ]; then ${waitBlock}; exit 0; fi
exit 0
`,
		{ mode: 0o755 },
	);
}

describe("COMS RPC shutdown helpers, protocol & socket client (#1488)", { concurrency: false }, () => {
	it("validates supervised rpc context and shutdown capability token", () => {
		assert.equal(isSupervisedRpcShutdownCtx({ mode: "rpc", shutdown: () => {} }, { PI_COMS_SUPERVISED_PEER: "1" }), true);
		assert.equal(isSupervisedRpcShutdownCtx({ mode: "tui", shutdown: () => {} }, { PI_COMS_SUPERVISED_PEER: "1" }), false);
		assert.equal(isSupervisedRpcShutdownCtx({ mode: "rpc", shutdown: () => {} }, {}), false);
		assert.equal(isAuthorizedShutdownToken("tok-1", "tok-1"), true);
		assert.equal(isAuthorizedShutdownToken("wrong", "tok-1"), false);
		assert.equal(isAuthorizedShutdownToken(undefined, "tok-1"), false);
	});

	it("cleans up registry/socket, persists piSessionId, reports busy, and deduplicates concurrent shutdown requests", async () => {
		const token = "cap-token-idle-01";
		await withPeerEnv({ PI_COMS_SUPERVISED_PEER: "1", PI_COMS_SHUTDOWN_TOKEN: token, PI_COMS_INSTANCE_ID: "inst-1" }, async () => {
			let registryPresentDuringShutdown = true;
			const peer = await bootRuntime({
				name: "revive-rpc", project: "p1", sessionId: "s-idle-1", piSessionId: "pi-session-abc",
				mode: "rpc", isIdle: () => true,
				onShutdown: () => { registryPresentDuringShutdown = existsSync(peer.registryFile); },
			});
			assert.equal(JSON.parse(readFileSync(peer.registryFile, "utf-8")).instance_id, "inst-1");
			const peersDir = join(peer.comsDir, "peers");
			mkdirSync(peersDir, { recursive: true });
			const statePath = join(peersDir, "revive-rpc@p1.json");
			writeFileSync(statePath, JSON.stringify({ cname: "revive-rpc", project: "p1", pid: 99991, childPid: process.pid }));

			const res = await requestPeerShutdown(peer.self.endpoint, { reason: "test_idle", shutdownToken: token, timeoutMs: 3_000 });
			assert.equal(res.ok, true);
			if (res.ok) assert.equal(res.busy, false);
			assert.equal(await waitFor(() => peer.getShutdownCalls() === 1, 3_000), true);
			assert.equal(registryPresentDuringShutdown, false);
			assert.equal(existsSync(peer.self.endpoint), false);
			assert.equal(JSON.parse(readFileSync(statePath, "utf-8")).piSessionId, "pi-session-abc");

			// Busy + concurrent shutdown requests both ack while ctx.shutdown runs once
			const busyPeer = await bootRuntime({ name: "dup-rpc", project: "p1", sessionId: "s-dup-1", mode: "rpc", isIdle: () => false });
			const [r1, r2] = await Promise.all([
				requestPeerShutdown(busyPeer.self.endpoint, { msgId: "dup-1", shutdownToken: token, timeoutMs: 3_000 }),
				requestPeerShutdown(busyPeer.self.endpoint, { msgId: "dup-2", shutdownToken: token, timeoutMs: 3_000 }),
			]);
			assert.equal(r1.ok && r2.ok, true);
			assert.equal((r1.ok && r1.busy) || (r2.ok && r2.busy), true);
			assert.equal((r1.ok && r1.alreadyShuttingDown) || (r2.ok && r2.alreadyShuttingDown), true);
			assert.equal(await waitFor(() => busyPeer.getShutdownCalls() === 1, 3_000), true);
			await new Promise((r) => setTimeout(r, 80));
			assert.equal(busyPeer.getShutdownCalls(), 1);
		});
	});

	it("rejects unauthorized tokens, rejects interactive TUI peers, and handles socket nack/timeout", async () => {
		await withPeerEnv({ PI_COMS_SUPERVISED_PEER: "1", PI_COMS_SHUTDOWN_TOKEN: "expected-secret-token" }, async () => {
			const peer = await bootRuntime({ name: "auth-peer", project: "p1", sessionId: "s-auth-1", mode: "rpc" });
			for (const opts of [{ timeoutMs: 3_000 }, { shutdownToken: "wrong-token", timeoutMs: 3_000 }]) {
				const res = await requestPeerShutdown(peer.self.endpoint, opts);
				assert.equal(res.ok, false);
				if (!res.ok) assert.equal(res.reason, "nack");
			}
			assert.equal(peer.getShutdownCalls(), 0);
			assert.equal(peer.runtime.isActive(), true);
		});

		await withPeerEnv({ PI_COMS_SUPERVISED_PEER: undefined, PI_COMS_SHUTDOWN_TOKEN: "tok-ignored" }, async () => {
			const tui = await bootRuntime({ name: "tui-peer", project: "p1", sessionId: "s-tui-1", mode: "tui" });
			const res = await requestPeerShutdown(tui.self.endpoint, { shutdownToken: "tok-ignored", timeoutMs: 3_000 });
			assert.equal(res.ok, false);
			assert.equal(tui.getShutdownCalls(), 0);
		});

		// Silent unix socket returns timeout
		const sockPath = join(createTmp("rpc-to-"), "silent.sock");
		const server = net.createServer(() => {});
		await new Promise<void>((r) => server.listen(sockPath, r));
		try {
			const res = await requestPeerShutdown(sockPath, { timeoutMs: 80 });
			assert.equal(res.ok, false);
			if (!res.ok) assert.equal(res.reason, "timeout");
		} finally {
			server.close();
		}
	});
});

describe("coms-peer-supervisor graceful RPC shutdown (#1488)", { concurrency: false }, () => {
	it("exits via graceful RPC on cooperative peer and escalates to SIGTERM/SIGKILL when wedged", async () => {
		// 1. Cooperative peer -> rpc-graceful, no SIGTERM, no persisted shutdownToken
		const coop = makeRpcStubHarness({ exitOnShutdown: true, piSessionId: "pi-sess-clean-0" });
		const sup1 = spawnSupervisor(["peer1", "--project", "proj", "--cwd", coop.root], coop.home, coop.coms, coop.bin, 5_000);
		const rec1Path = join(coop.coms, "peers", "peer1@proj.json");
		assert.equal(await waitFor(() => existsSync(rec1Path) && existsSync(coop.readyFile)), true);
		assert.equal(await new Promise<number | null>((r) => { sup1.on("exit", r); sup1.kill("SIGTERM"); }), 0);
		assert.equal(existsSync(coop.tokenMismatchMarker), false);
		assert.equal(existsSync(coop.shutdownMarker), true);
		assert.equal(existsSync(coop.sigtermMarker), false);
		assert.equal(existsSync(coop.registryFile), false);
		const rec1 = JSON.parse(readFileSync(rec1Path, "utf-8"));
		assert.equal(rec1.shutdownMode, "rpc-graceful");
		assert.equal(rec1.piSessionId, "pi-sess-clean-0");
		assert.equal("shutdownToken" in rec1, false);

		// 2. Wedged peer ignoring RPC -> SIGTERM escalation
		const wedged = makeRpcStubHarness({ exitOnShutdown: false, ignoreSigterm: false });
		const sup2 = spawnSupervisor(["peer1", "--project", "proj", "--cwd", wedged.root], wedged.home, wedged.coms, wedged.bin, 600);
		const rec2Path = join(wedged.coms, "peers", "peer1@proj.json");
		assert.equal(await waitFor(() => existsSync(rec2Path) && existsSync(wedged.readyFile)), true);
		assert.equal(await new Promise<number | null>((r) => { sup2.on("exit", r); sup2.kill("SIGTERM"); }), 0);
		assert.equal(existsSync(wedged.sigtermMarker), true);
		assert.equal(existsSync(wedged.registryFile), false);
		assert.equal(JSON.parse(readFileSync(rec2Path, "utf-8")).shutdownMode, "signal");

		// 3. Wedged peer ignoring RPC + SIGTERM -> SIGKILL forced
		const stubborn = makeRpcStubHarness({ exitOnShutdown: false, ignoreSigterm: true });
		const sup3 = spawnSupervisor(["peer1", "--project", "proj", "--cwd", stubborn.root], stubborn.home, stubborn.coms, stubborn.bin, 500);
		const rec3Path = join(stubborn.coms, "peers", "peer1@proj.json");
		assert.equal(await waitFor(() => existsSync(rec3Path) && existsSync(stubborn.readyFile)), true);
		assert.equal(await new Promise<number | null>((r) => { sup3.on("exit", r); sup3.kill("SIGTERM"); }), 0);
		const rec3 = JSON.parse(readFileSync(rec3Path, "utf-8"));
		assert.equal(rec3.exitSignal, "SIGKILL");
		assert.equal(rec3.forced, true);
	});

	it("preserves replacement peer registry when native supervisor loses ownership", async () => {
		const h = makeRpcStubHarness({ exitOnShutdown: false, ignoreSigterm: false });
		const sup = spawnSupervisor(["peer1", "--project", "proj", "--cwd", h.root], h.home, h.coms, h.bin, 600);
		const recordPath = join(h.coms, "peers", "peer1@proj.json");
		assert.equal(await waitFor(() => existsSync(recordPath) && existsSync(h.readyFile)), true);

		const orig = JSON.parse(readFileSync(recordPath, "utf-8"));
		writeFileSync(recordPath, JSON.stringify({ cname: "peer1", project: "proj", pid: 999999, childPid: orig.childPid }));
		writeFileSync(h.registryFile, JSON.stringify({ ...JSON.parse(readFileSync(h.registryFile, "utf-8")), instance_id: "replacement-instance-id" }));

		assert.equal(await new Promise<number | null>((r) => { sup.on("exit", r); sup.kill("SIGTERM"); }), 0);
		assert.equal(existsSync(h.registryFile), true);
		assert.equal(existsSync(h.socketPath), true);
	});

	it("supports Podman graceful RPC shutdown, instance_id isolation, and podman stop fallback", async () => {
		// 1. Podman graceful RPC shutdown (token via env only, skips `podman stop`)
		{
			const tmpHome = createTmp("pod-rpc-h-"), repoDir = createTmp("pod-rpc-r-"), binDir = createTmp("pod-rpc-b-");
			const comsDir = join(tmpHome, ".pi", "coms"), podmanLog = join(tmpHome, "podman.log");
			const waitRelease = join(tmpHome, "release-wait"), shutdownMarker = join(tmpHome, "saw-shutdown"), envCapture = join(tmpHome, "env.json");
			const cname = "ctr-rpc", project = "demo", fakeCid = "abcd1234".repeat(8);
			initTempGitRepo(repoDir);
			const agentsDir = join(comsDir, "projects", project, "agents"), socketsDir = join(comsDir, "sockets");
			mkdirSync(agentsDir, { recursive: true }); mkdirSync(socketsDir, { recursive: true });
			const socketPath = join(socketsDir, "ctr-sid.sock"), registryFile = join(agentsDir, "ctr-sid.json");

			let expectedToken = "";
			const server = net.createServer((sock) => {
				let buf = "";
				sock.on("data", (chunk) => {
					buf += chunk.toString("utf-8");
					const nl = buf.indexOf("\n");
					if (nl < 0) return;
					const msg = JSON.parse(buf.slice(0, nl));
					if (msg.type === "shutdown" && expectedToken && msg.shutdown_token === expectedToken) {
						writeFileSync(shutdownMarker, "1");
						sock.end(`${JSON.stringify({ type: "ack", msg_id: msg.msg_id, busy: false })}\n`, () => {
							try { rmSync(registryFile, { force: true }); } catch { /* ignore */ }
							writeFileSync(waitRelease, "0");
						});
					}
				});
			});
			await new Promise<void>((r) => server.listen(socketPath, r));
			try {
				writeFakePodman(binDir, podmanLog, fakeCid, { envCapture, waitRelease });
				const sup = spawnSupervisor([cname, "--project", project, "--cwd", repoDir, "--sandbox", "podman", "--image", "localhost/pi-peer:111122223333"], tmpHome, comsDir, binDir, 4_000);
				const statePath = join(comsDir, "peers", `${cname}@${project}.json`);
				assert.equal(await waitFor(() => existsSync(statePath) && existsSync(envCapture)), true);
				const captured = JSON.parse(readFileSync(envCapture, "utf-8"));
				expectedToken = captured.shutdownToken;
				assert.equal(readFileSync(podmanLog, "utf-8").includes(expectedToken), false);

				writeFileSync(registryFile, JSON.stringify({ coms_session_id: "ctr-sid", name: cname, pid: 1, container: buildPeerContainerName(project, cname), endpoint: socketPath, pi_session_id: "pi-pod-1", instance_id: captured.instanceId }));
				assert.equal(await new Promise<number | null>((r) => { sup.on("exit", r); sup.kill("SIGTERM"); }), 0);
				assert.equal(existsSync(shutdownMarker), true);
				const calls = readFileSync(podmanLog, "utf-8");
				assert.doesNotMatch(calls, /^stop /m);
				assert.match(calls, new RegExp(`rm -f -- ${fakeCid}`));
				assert.equal(JSON.parse(readFileSync(statePath, "utf-8")).shutdownMode, "rpc-graceful");
			} finally { server.close(); }
		}

		// 2. Replacement instance_id isolation + podman stop fallback when matching socket is absent
		{
			const tmpHome = createTmp("pod-iso-h-"), repoDir = createTmp("pod-iso-r-"), binDir = createTmp("pod-iso-b-");
			const comsDir = join(tmpHome, ".pi", "coms"), podmanLog = join(tmpHome, "podman.log"), replacementHit = join(tmpHome, "hit");
			const cname = "ctr-iso", project = "demo", fakeCid = "1234abcd".repeat(8);
			initTempGitRepo(repoDir);
			const agentsDir = join(comsDir, "projects", project, "agents"), socketsDir = join(comsDir, "sockets");
			mkdirSync(agentsDir, { recursive: true }); mkdirSync(socketsDir, { recursive: true });
			const socketPath = join(socketsDir, "repl-sid.sock"), registryFile = join(agentsDir, "repl-sid.json");
			const server = net.createServer((sock) => sock.once("data", () => { writeFileSync(replacementHit, "1"); sock.end(); }));
			await new Promise<void>((r) => server.listen(socketPath, r));
			try {
				writeFileSync(registryFile, JSON.stringify({ coms_session_id: "repl-sid", name: cname, pid: 1, container: buildPeerContainerName(project, cname), endpoint: socketPath, instance_id: "brand-new-replacement" }));
				writeFakePodman(binDir, podmanLog, fakeCid);
				const sup = spawnSupervisor([cname, "--project", project, "--cwd", repoDir, "--sandbox", "podman", "--image", "localhost/pi-peer:111122223333"], tmpHome, comsDir, binDir, 2_000);
				const statePath = join(comsDir, "peers", `${cname}@${project}.json`);
				assert.equal(await waitFor(() => existsSync(statePath)), true);
				assert.equal(await new Promise<number | null>((r) => { sup.on("exit", r); sup.kill("SIGTERM"); }), 0);
				assert.equal(existsSync(replacementHit), false);
				assert.equal(existsSync(registryFile), true);
				const calls = readFileSync(podmanLog, "utf-8");
				assert.match(calls, new RegExp(`stop -t \\d+ -- ${fakeCid}`));
				assert.match(calls, new RegExp(`rm -f -- ${fakeCid}`));
				assert.equal(JSON.parse(readFileSync(statePath, "utf-8")).shutdownMode, "signal");
			} finally { server.close(); }
		}
	});

	it("handles SIGTERM synchronously on first Podman state-file write and interrupts slow startup inspect (#1756)", async () => {
		const repoDir = createTmp("pod-sigterm-r-");
		initTempGitRepo(repoDir);

		// 1. Deterministic barrier: deliver SIGTERM synchronously inside the very first writeFileSync(statePath)
		{
			const tmpHome = createTmp("pod-sigterm-h-"), binDir = createTmp("pod-sigterm-b-");
			const comsDir = join(tmpHome, ".pi", "coms"), peersDir = join(comsDir, "peers"), podmanLog = join(tmpHome, "podman.log");
			const waitRelease = join(tmpHome, "release-wait"), probeOut = join(tmpHome, "probe.json");
			const cname = "ctr-race-0", project = "demo", fakeCid = "0fedcba9".repeat(8);
			const statePath = join(peersDir, `${cname}@${project}.json`);
			mkdirSync(peersDir, { recursive: true });
			writeFakePodman(binDir, podmanLog, fakeCid, { waitRelease });
			const probePath = writeFirstStateWriteSigtermProbe(tmpHome);

			const sup = spawnSupervisor(
				[cname, "--project", project, "--cwd", repoDir, "--sandbox", "podman", "--image", "localhost/pi-peer:111122223333"],
				tmpHome,
				comsDir,
				binDir,
				2_000,
				{
					nodeArgs: ["--import", probePath],
					extraEnv: { PI_TEST_STATE_PATH: statePath, PI_TEST_PROBE_OUT: probeOut },
				},
			);
			try {
				const exit = await waitForExitWithTimeout(sup, 8_000);
				assert.equal(exit.timedOut, false, "Podman supervisor did not exit within timeout after first-write SIGTERM");
				assert.deepEqual({ code: exit.code, signal: exit.signal }, { code: 0, signal: null });
			} finally {
				try { if (!existsSync(waitRelease)) writeFileSync(waitRelease, "0"); } catch { /* ignore */ }
				if (sup.exitCode === null && sup.signalCode === null) {
					try { sup.kill("SIGKILL"); } catch { /* already gone */ }
				}
			}

			const probe = JSON.parse(readFileSync(probeOut, "utf-8"));
			assert.ok(probe.sigtermListeners >= 1, "SIGTERM handler must be registered before first statePath write");
			assert.ok(probe.sigintListeners >= 1, "SIGINT handler must be registered before first statePath write");
			assert.ok(probe.sighupListeners >= 1, "SIGHUP handler must be registered before first statePath write");

			const calls = readFileSync(podmanLog, "utf-8");
			assert.match(calls, new RegExp(`stop -t \\d+ -- ${fakeCid}`));
			assert.match(calls, new RegExp(`rm -f -- ${fakeCid}`));
			assert.equal(existsSync(waitRelease), true, "fake podman waiter should be released on stop/rm");
			const state = JSON.parse(readFileSync(statePath, "utf-8"));
			assert.equal(state.containerId, fakeCid);
			assert.equal(state.shutdownMode, "signal");
			assert.equal(state.stopSignal, "SIGTERM");
			assert.ok(state.exitedAt);
		}

		// 2. Startup SIGTERM during slow `podman inspect` aborts PID discovery immediately instead of stalling
		{
			const tmpHome = createTmp("pod-inspect-h-"), binDir = createTmp("pod-inspect-b-");
			const comsDir = join(tmpHome, ".pi", "coms"), podmanLog = join(tmpHome, "podman.log");
			const inspectMarker = join(tmpHome, "inspect-started"), waitRelease = join(tmpHome, "release-wait");
			const cname = "ctr-inspect", project = "demo", fakeCid = "1fedcba9".repeat(8);
			const statePath = join(comsDir, "peers", `${cname}@${project}.json`);
			writeFakePodman(binDir, podmanLog, fakeCid, { inspectMarker, inspectSleepSec: 4, waitRelease });

			const sup = spawnSupervisor(
				[cname, "--project", project, "--cwd", repoDir, "--sandbox", "podman", "--image", "localhost/pi-peer:111122223333"],
				tmpHome,
				comsDir,
				binDir,
				2_000,
			);
			try {
				assert.equal(await waitFor(() => existsSync(inspectMarker), 8_000), true);
				const stopStartedAt = Date.now();
				sup.kill("SIGTERM");
				const exit = await waitForExitWithTimeout(sup, 3_000);
				const elapsedMs = Date.now() - stopStartedAt;
				assert.equal(exit.timedOut, false, "Podman supervisor stalled on slow podman inspect after SIGTERM");
				assert.deepEqual({ code: exit.code, signal: exit.signal }, { code: 0, signal: null });
				assert.ok(elapsedMs < 3_000, `expected immediate shutdown during inspect, took ${elapsedMs}ms`);
			} finally {
				try { if (!existsSync(waitRelease)) writeFileSync(waitRelease, "0"); } catch { /* ignore */ }
				if (sup.exitCode === null && sup.signalCode === null) {
					try { sup.kill("SIGKILL"); } catch { /* already gone */ }
				}
			}

			const calls = readFileSync(podmanLog, "utf-8");
			assert.match(calls, new RegExp(`stop -t \\d+ -- ${fakeCid}`));
			assert.match(calls, new RegExp(`rm -f -- ${fakeCid}`));
			const state = JSON.parse(readFileSync(statePath, "utf-8"));
			assert.equal(state.containerId, fakeCid);
			assert.equal(state.stopSignal, "SIGTERM");
			assert.ok(state.exitedAt);
		}

		// 3. Failed `podman inspect` retries without host bridges stay alive and publish peer state
		{
			const tmpHome = createTmp("pod-retry-h-"), binDir = createTmp("pod-retry-b-");
			const comsDir = join(tmpHome, ".pi", "coms"), podmanLog = join(tmpHome, "podman.log");
			const inspectCounterFile = join(tmpHome, "inspect-count"), waitRelease = join(tmpHome, "release-wait");
			const noBridgesFile = join(tmpHome, "not-a-tmpdir");
			writeFileSync(noBridgesFile, "force host bridges off");
			const cname = "ctr-retry", project = "demo", fakeCid = "2fedcba9".repeat(8);
			const statePath = join(comsDir, "peers", `${cname}@${project}.json`);
			writeFakePodman(binDir, podmanLog, fakeCid, { inspectFailCount: 2, inspectCounterFile, waitRelease });

			const sup = spawnSupervisor(
				[cname, "--project", project, "--cwd", repoDir, "--sandbox", "podman", "--image", "localhost/pi-peer:111122223333"],
				tmpHome,
				comsDir,
				binDir,
				2_000,
				{ extraEnv: { TMPDIR: noBridgesFile } },
			);
			try {
				assert.equal(await waitFor(() => existsSync(statePath), 8_000), true, "supervisor exited before publishing state after failed inspect probes");
				const started = JSON.parse(readFileSync(statePath, "utf-8"));
				assert.equal(started.childPid, process.pid);
				assert.equal(Number.parseInt(readFileSync(inspectCounterFile, "utf-8").trim(), 10), 3);

				sup.kill("SIGTERM");
				const exit = await waitForExitWithTimeout(sup, 8_000);
				assert.equal(exit.timedOut, false);
				assert.deepEqual({ code: exit.code, signal: exit.signal }, { code: 0, signal: null });
			} finally {
				try { if (!existsSync(waitRelease)) writeFileSync(waitRelease, "0"); } catch { /* ignore */ }
				if (sup.exitCode === null && sup.signalCode === null) {
					try { sup.kill("SIGKILL"); } catch { /* already gone */ }
				}
			}

			const calls = readFileSync(podmanLog, "utf-8");
			assert.match(calls, new RegExp(`stop -t \\d+ -- ${fakeCid}`));
			assert.match(calls, new RegExp(`rm -f -- ${fakeCid}`));
		}

		// 4. Early RPC shutdown ack during slow inspect without host bridges keeps graceTimer alive and escalates to podman stop
		{
			const tmpHome = createTmp("pod-early-rpc-h-"), binDir = createTmp("pod-early-rpc-b-");
			const comsDir = join(tmpHome, ".pi", "coms"), podmanLog = join(tmpHome, "podman.log");
			const inspectMarker = join(tmpHome, "inspect-started"), envCapture = join(tmpHome, "env.json");
			const waitRelease = join(tmpHome, "release-wait"), shutdownMarker = join(tmpHome, "saw-shutdown");
			const noBridgesFile = join(tmpHome, "not-a-tmpdir");
			writeFileSync(noBridgesFile, "force host bridges off");
			const cname = "ctr-early-rpc", project = "demo", fakeCid = "3fedcba9".repeat(8);
			const statePath = join(comsDir, "peers", `${cname}@${project}.json`);
			const agentsDir = join(comsDir, "projects", project, "agents"), socketsDir = join(comsDir, "sockets");
			mkdirSync(agentsDir, { recursive: true });
			mkdirSync(socketsDir, { recursive: true });
			const socketPath = join(socketsDir, "early-sid.sock"), registryFile = join(agentsDir, "early-sid.json");

			let expectedToken = "";
			const server = net.createServer((sock) => {
				let buf = "";
				sock.on("data", (chunk) => {
					buf += chunk.toString("utf-8");
					const nl = buf.indexOf("\n");
					if (nl < 0) return;
					const msg = JSON.parse(buf.slice(0, nl));
					if (msg.type === "shutdown" && expectedToken && msg.shutdown_token === expectedToken) {
						writeFileSync(shutdownMarker, "1");
						// Ack but stay wedged (do NOT release waitRelease) to verify graceTimer stays ref'd and escalates
						sock.end(`${JSON.stringify({ type: "ack", msg_id: msg.msg_id, busy: true })}\n`);
					}
				});
			});
			await new Promise<void>((r) => server.listen(socketPath, r));
			try {
				writeFakePodman(binDir, podmanLog, fakeCid, { envCapture, inspectMarker, inspectSleepSec: 4, waitRelease });
				const sup = spawnSupervisor(
					[cname, "--project", project, "--cwd", repoDir, "--sandbox", "podman", "--image", "localhost/pi-peer:111122223333"],
					tmpHome,
					comsDir,
					binDir,
					600,
					{ extraEnv: { TMPDIR: noBridgesFile } },
				);
				try {
					assert.equal(await waitFor(() => existsSync(inspectMarker) && existsSync(envCapture), 8_000), true);
					const captured = JSON.parse(readFileSync(envCapture, "utf-8"));
					expectedToken = captured.shutdownToken;
					writeFileSync(
						registryFile,
						JSON.stringify({
							coms_session_id: "early-sid",
							name: cname,
							pid: 1,
							container: buildPeerContainerName(project, cname),
							endpoint: socketPath,
							pi_session_id: "pi-early-1",
							instance_id: captured.instanceId,
						}),
					);
					sup.kill("SIGTERM");
					const exit = await waitForExitWithTimeout(sup, 8_000);
					assert.equal(exit.timedOut, false);
					assert.deepEqual({ code: exit.code, signal: exit.signal }, { code: 0, signal: null });
				} finally {
					try { if (!existsSync(waitRelease)) writeFileSync(waitRelease, "0"); } catch { /* ignore */ }
					if (sup.exitCode === null && sup.signalCode === null) {
						try { sup.kill("SIGKILL"); } catch { /* already gone */ }
					}
				}

				assert.equal(existsSync(shutdownMarker), true);
				const calls = readFileSync(podmanLog, "utf-8");
				assert.match(calls, new RegExp(`stop -t \\d+ -- ${fakeCid}`));
				assert.match(calls, new RegExp(`rm -f -- ${fakeCid}`));
				const state = JSON.parse(readFileSync(statePath, "utf-8"));
				assert.equal(state.shutdownMode, "signal");
				assert.equal(state.stopSignal, "SIGTERM");
				assert.ok(state.exitedAt);
			} finally {
				server.close();
			}
		}

		// 5. Revived peer exiting during PID discovery supersedes predecessor's stopped record and cleans up its own registry entry
		{
			const tmpHome = createTmp("pod-revive-exit-h-"), binDir = createTmp("pod-revive-exit-b-");
			const comsDir = join(tmpHome, ".pi", "coms"), peersDir = join(comsDir, "peers"), podmanLog = join(tmpHome, "podman.log");
			const inspectMarker = join(tmpHome, "inspect-started"), envCapture = join(tmpHome, "env.json"), waitRelease = join(tmpHome, "release-wait");
			const cname = "ctr-revive", project = "demo", fakeCid = "4fedcba9".repeat(8);
			const statePath = join(peersDir, `${cname}@${project}.json`);
			const agentsDir = join(comsDir, "projects", project, "agents"), socketsDir = join(comsDir, "sockets");
			mkdirSync(peersDir, { recursive: true });
			mkdirSync(agentsDir, { recursive: true });
			mkdirSync(socketsDir, { recursive: true });

			// Predecessor's retired state record left on disk (revive flow)
			writeFileSync(
				statePath,
				JSON.stringify({
					cname,
					project,
					pid: 11111,
					containerId: "00000000".repeat(8),
					startedAt: "2020-01-01T00:00:00.000Z",
					exitedAt: "2020-01-01T00:01:00.000Z",
					exitCode: 0,
				}),
			);
			const socketPath = join(socketsDir, "revive-sid.sock"), registryFile = join(agentsDir, "revive-sid.json");
			writeFileSync(socketPath, "");
			writeFakePodman(binDir, podmanLog, fakeCid, { envCapture, inspectMarker, inspectSleepSec: 4, waitRelease });

			const sup = spawnSupervisor(
				[cname, "--project", project, "--cwd", repoDir, "--sandbox", "podman", "--image", "localhost/pi-peer:111122223333"],
				tmpHome,
				comsDir,
				binDir,
				2_000,
			);
			try {
				assert.equal(await waitFor(() => existsSync(inspectMarker) && existsSync(envCapture), 8_000), true);
				const captured = JSON.parse(readFileSync(envCapture, "utf-8"));
				writeFileSync(
					registryFile,
					JSON.stringify({
						coms_session_id: "revive-sid",
						name: cname,
						pid: 1,
						container: buildPeerContainerName(project, cname),
						endpoint: socketPath,
						pi_session_id: "pi-revive-42",
						instance_id: captured.instanceId,
					}),
				);
				// Container exits during PID discovery (before initial state write)
				writeFileSync(waitRelease, "42");
				const exit = await waitForExitWithTimeout(sup, 8_000);
				assert.equal(exit.timedOut, false);
				assert.deepEqual({ code: exit.code, signal: exit.signal }, { code: 0, signal: null });
			} finally {
				try { if (!existsSync(waitRelease)) writeFileSync(waitRelease, "0"); } catch { /* ignore */ }
				if (sup.exitCode === null && sup.signalCode === null) {
					try { sup.kill("SIGKILL"); } catch { /* already gone */ }
				}
			}

			assert.equal(existsSync(registryFile), false, "revived peer's own registry entry must be cleaned up on early exit");
			assert.equal(existsSync(socketPath), false, "revived peer's own socket must be cleaned up on early exit");
			const calls = readFileSync(podmanLog, "utf-8");
			assert.match(calls, new RegExp(`rm -f -- ${fakeCid}`));
			const state = JSON.parse(readFileSync(statePath, "utf-8"));
			assert.equal(state.containerId, fakeCid);
			assert.equal(state.exitCode, 42);
			assert.equal(state.piSessionId, "pi-revive-42");
			assert.ok(state.exitedAt && state.exitedAt > "2020-01-01T00:01:00.000Z");
		}
	});
});

describe("real Pi 1.7.0 supervised RPC peer shutdown E2E (#1488)", { skip: process.env.PI_RPC_SHUTDOWN_E2E !== "1" }, () => {
	it("exits with code 0 running session_shutdown hooks on real Pi 1.7.0", async () => {
		const root = createTmp("pi170-e2e-");
		const workDir = join(root, "w"), agentDir = join(root, "a"), comsDir = join(root, "c"), extDir = join(agentDir, "extensions");
		const probeFile = join(root, "session-shutdown.json"), e2eHome = join(root, "h");
		for (const d of [join(workDir, ".pi"), extDir, comsDir, e2eHome]) mkdirSync(d, { recursive: true });
		writeFileSync(join(workDir, ".pi", "pi-config-settings.json"), JSON.stringify({ coms_dir: comsDir }, null, 2));
		comsEnvRestorers.push(withIsolatedComsEnv(comsDir));
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ enableInstallTelemetry: false, packages: [process.cwd()] }, null, 2));
		writeFileSync(join(extDir, "shutdown-probe.ts"), `import fs from "node:fs"; export default (pi: any) => { pi.on("session_shutdown", (e: any) => fs.writeFileSync(${JSON.stringify(probeFile)}, JSON.stringify({ fired: true, reason: e?.reason ?? null }))); };\n`);

		const sup = spawn(process.execPath, [SUPERVISOR_SCRIPT, "real-pi-1488", "--project", "e2e1488", "--cwd", workDir, "--agent-dir", agentDir], {
			env: isolatedChildEnv(e2eHome, { PI_COMS_DIR: comsDir, PI_LOG_COMS: "debug" }), stdio: "ignore",
		});
		spawnedChildren.push(sup);

		const agentsDir = join(comsDir, "projects", "e2e1488", "agents");
		let regEntry: { file: string; entry: any } | null = null;
		assert.equal(await waitFor(() => {
			if (!existsSync(agentsDir)) return false;
			for (const file of readdirSync(agentsDir)) {
				if (!file.endsWith(".json")) continue;
				try {
					const parsed = JSON.parse(readFileSync(join(agentsDir, file), "utf-8"));
					if (parsed?.name === "real-pi-1488") { regEntry = { file: join(agentsDir, file), entry: parsed }; return true; }
				} catch { /* transient */ }
			}
			return false;
		}, 30_000), true);

		const { entry, file: regFile } = regEntry!;
		assert.equal((await requestPeerShutdown(entry.endpoint, { reason: "spoof", timeoutMs: 3_000 })).ok, false);
		assert.equal(await new Promise<number | null>((r) => { sup.on("exit", r); sup.kill("SIGTERM"); }), 0);
		const finalState = JSON.parse(readFileSync(join(comsDir, "peers", "real-pi-1488@e2e1488.json"), "utf-8"));
		assert.equal(finalState.shutdownMode, "rpc-graceful");
		assert.equal(existsSync(regFile), false);
		assert.equal(JSON.parse(readFileSync(probeFile, "utf-8")).fired, true);
	});
});
