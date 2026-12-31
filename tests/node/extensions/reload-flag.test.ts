/**
 * reload-flag extension tests (agent-triggered extension reload handshake).
 */
import { test, describe, it } from "node:test";
import assert from "node:assert/strict";
import { rmSync, mkdirSync, writeFileSync, existsSync, readFileSync, utimesSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import reloadExtension, {
  shouldSkipReloadFlag,
  isHandshakeParticipant,
  RELOAD_COMMAND,
  RELOAD_DISPATCH_ACK_TIMEOUT_MS,
  runReloadFlagCommand,
  parkReloadNonce,
  pendingOwnerIsClaimable,
  reloadFlagPath,
  reloadPendingPath,
  reloadDonePath,
} from "../../../extensions/reload-flag/index.js";
import { clearLogLevelCache } from "../../../extensions/shared/file-logger.js";
import { useMemoryFileSystem } from "../helpers/memory-file-system.js";
import { useSupportedPiVersion } from "../helpers/pi-version-env.js";

useMemoryFileSystem();
useSupportedPiVersion();

type Handler = (event: any, ctx: any) => Promise<void>;
type CommandHandler = (args: string, ctx: any) => Promise<void>;

interface Registered {
  handlers: Map<string, Handler>;
  commands: Map<string, CommandHandler>;
  sent: { text: string; options?: any }[];
  messages: { customType: string; content: string; details?: any; options?: any }[];
}

function register(getPendingNamespaces: () => any[] = () => []): Registered {
  const reg: Registered = { handlers: new Map(), commands: new Map(), sent: [], messages: [] };
  const pi = {
    getPendingNamespaces,
    on: (name: string, fn: Handler) => reg.handlers.set(name, fn),
    registerCommand: (name: string, opts: { handler: CommandHandler }) => reg.commands.set(name, opts.handler),
    sendUserMessage: (text: string, options?: any) => { reg.sent.push({ text, options }); },
    sendMessage: (message: any, options?: any) => { reg.messages.push({ ...message, options }); },
  };
  reloadExtension(pi as any);
  return reg;
}

function makeCwd(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reload-flag-"));
  mkdirSync(path.join(dir, ".pi", "run"), { recursive: true });
  mkdirSync(path.join(dir, ".pi", "tmp"), { recursive: true });
  // When this process started: that is how a reused PID is noticed.
  mkdirSync(`/proc/${process.pid}`, { recursive: true });
  writeFileSync(`/proc/${process.pid}/stat`, `${process.pid} (node) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 999999 0 0\n`);
  return dir;
}

function legacyPath(cwd: string, name: string): string {
  return path.join(cwd, ".pi", "tmp", name);
}

function makeCtx(cwd: string, reloads: { count: number }, sessionId = "test-session", mode = "agent") {
  return {
    cwd, mode,
    sessionManager: { getSessionId: () => sessionId },
    reload: async () => { reloads.count++; },
  };
}

function captureLogs(t: any): string[] {
  const records: string[] = [];
  const prevSid = (globalThis as any).__piConfigSessionId;
  (globalThis as any).__piConfigSessionId = prevSid || "reload-flag-test";
  const mkdir = fs.mkdirSync;
  t.mock.method(fs, "mkdirSync", (target: fs.PathLike, ...args: any[]) => {
    if (String(target).includes(`${path.sep}.pi${path.sep}logs${path.sep}`)) return undefined;
    return (mkdir as any)(target, ...args);
  });
  t.mock.method(fs, "appendFileSync", (_target: fs.PathOrFileDescriptor, data: any) => {
    const line = String(data);
    if (line.includes("[reload-flag]")) records.push(line);
  });
  syncBuiltinESMExports();
  t.after(() => {
    if (prevSid === undefined) delete (globalThis as any).__piConfigSessionId;
    else (globalThis as any).__piConfigSessionId = prevSid;
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return records;
}

describe("reload-flag", () => {
  test("dispatches /reload-flag once when non-empty flag appears, ignores empty mid-write flag, waits for idle, and never throws without reload()", async () => {
    const reg = register();
    assert.ok(reg.commands.has("reload-flag"));
    const cwd = makeCwd();
    try {
      const reloads = { count: 0 };
      const ctx = makeCtx(cwd, reloads);
      await reg.handlers.get("session_start")!({ reason: "startup" }, ctx);

      // Empty mid-write flag does not dispatch; non-empty flag dispatches once
      writeFileSync(reloadFlagPath(cwd), "");
      await reg.handlers.get("turn_end")!({}, ctx);
      assert.equal(reg.sent.length, 0);

      writeFileSync(reloadFlagPath(cwd), "nonce-1");
      await reg.handlers.get("turn_end")!({}, ctx);
      await reg.handlers.get("turn_end")!({}, ctx);
      assert.deepEqual(reg.sent.map((s) => s.text), [RELOAD_COMMAND]);
      assert.equal(reg.sent[0].options?.expandPromptTemplates, true);
      assert.equal(reg.sent[0].options?.deliverAs, "followUp");

      // Command waits for idle before calling reload, parks nonce, consumes flag
      const order: string[] = [];
      await runReloadFlagCommand({
        ...ctx,
        waitForIdle: async () => { order.push("waited"); },
        reload: async () => { reloads.count++; order.push("reloaded"); },
      });
      assert.deepEqual(order, ["waited", "reloaded"]);
      assert.equal(reloads.count, 1);
      assert.equal(existsSync(reloadFlagPath(cwd)), false);
      assert.equal(JSON.parse(readFileSync(reloadPendingPath(cwd), "utf-8")).nonce, "nonce-1");

      // Crash safety: ctx without reload() never throws
      rmSync(reloadPendingPath(cwd), { force: true });
      writeFileSync(reloadFlagPath(cwd), "nonce-3");
      await runReloadFlagCommand({ cwd });
      assert.equal(JSON.parse(readFileSync(reloadPendingPath(cwd), "utf-8")).nonce, "nonce-3");
      await reg.handlers.get("session_shutdown")!({}, undefined);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("completes handshake on reload session_start (pending -> done + continuation turn), cancels on shutdown, and ignores manual /reload without pending", async () => {
    const reg = register();
    const cwd = makeCwd();
    try {
      const reloads = { count: 0 };
      const ctx = makeCtx(cwd, reloads);

      // Manual /reload with no pending emits no continuation message
      await reg.handlers.get("session_start")!({ reason: "reload" }, ctx);
      await new Promise((r) => setTimeout(r, 350));
      assert.equal(reg.messages.length, 0);

      // Pending nonce -> done marker + continuation turn
      writeFileSync(reloadPendingPath(cwd), JSON.stringify({ nonce: "nonce-4", owner: `${process.pid}:test-session` }));
      await reg.handlers.get("session_start")!({ reason: "reload" }, ctx);
      assert.equal(existsSync(reloadPendingPath(cwd)), false);
      assert.equal(readFileSync(reloadDonePath(cwd), "utf-8"), "nonce-4");
      await new Promise((r) => setTimeout(r, 350));
      assert.equal(reg.messages.length, 1);
      assert.equal(reg.messages[0].customType, "reload-flag-done");
      assert.equal(reg.messages[0].options?.triggerTurn, true);

      // Immediate shutdown cancels continuation turn
      const reg2 = register();
      writeFileSync(reloadPendingPath(cwd), JSON.stringify({ nonce: "nonce-5", owner: `${process.pid}:test-session` }));
      await reg2.handlers.get("session_start")!({ reason: "reload" }, ctx);
      await reg2.handlers.get("session_shutdown")!({}, undefined);
      await new Promise((r) => setTimeout(r, 350));
      assert.equal(reg2.messages.length, 0);
      await reg.handlers.get("session_shutdown")!({}, undefined);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("holds the reload continuation until pending MCP servers have settled", async () => {
    let connect!: () => void;
    const ready = new Promise<void>((resolve) => { connect = resolve; });
    let pending: any[] = [{ namespace: { name: "mcp__docs" }, ready }];
    const reg = register(() => pending);
    const cwd = makeCwd();
    try {
      const ctx = makeCtx(cwd, { count: 0 });
      writeFileSync(reloadPendingPath(cwd), JSON.stringify({ nonce: "nonce-mcp", owner: `${process.pid}:test-session` }));
      await reg.handlers.get("session_start")!({ reason: "reload" }, ctx);
      await new Promise((r) => setTimeout(r, 350));
      assert.equal(reg.messages.length, 0);
      pending = [];
      connect();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(reg.messages.length, 1);
    } finally {
      await reg.handlers.get("session_shutdown")!({}, undefined);
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("drops a reload continuation when the session closes while MCP servers connect", async () => {
    let connect!: () => void;
    const ready = new Promise<void>((resolve) => { connect = resolve; });
    let pending: any[] = [{ namespace: { name: "mcp__docs" }, ready }];
    const reg = register(() => pending);
    const cwd = makeCwd();
    try {
      writeFileSync(reloadPendingPath(cwd), JSON.stringify({ nonce: "nonce-gone", owner: `${process.pid}:test-session` }));
      await reg.handlers.get("session_start")!({ reason: "reload" }, makeCtx(cwd, { count: 0 }));
      await new Promise((r) => setTimeout(r, 350));
      await reg.handlers.get("session_shutdown")!({}, undefined);
      pending = [];
      connect();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(reg.messages.length, 0);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("removes corrupt/empty pending files without wedging deploys, and preserves concurrently published valid pending", async (t) => {
    const records = captureLogs(t);
    const reg = register();
    const cwd = makeCwd();
    try {
      const ctx = makeCtx(cwd, { count: 0 });
      const pendingFile = reloadPendingPath(cwd);
      await reg.handlers.get("session_start")!({ reason: "startup" }, ctx);

      for (const bad of ["", "   ", "{truncated", "plain-nonce", JSON.stringify({ nonce: "n", owner: "bad-owner" })]) {
        writeFileSync(pendingFile, bad);
        await reg.handlers.get("turn_end")!({}, ctx);
        assert.equal(existsSync(pendingFile), false, `corrupt pending removed: ${bad}`);
        assert.equal(reg.sent.length, 0);
      }
      assert.ok(records.some((line) => line.includes("reload_pending_corrupt")));

      // Deploy flag dispatches after corrupt pending cleanup
      writeFileSync(pendingFile, "");
      writeFileSync(reloadFlagPath(cwd), "nonce-unwedged");
      await reg.handlers.get("turn_end")!({}, ctx);
      assert.equal(reg.sent.length, 1);

      // Corrupt pending cleanup preserves a valid pending published concurrently before rename
      const reg2 = register();
      await reg2.handlers.get("session_start")!({ reason: "startup" }, ctx);
      const valid = JSON.stringify({ nonce: "concurrent-valid", owner: "1:foreign" });
      writeFileSync(pendingFile, "");
      rmSync(reloadFlagPath(cwd), { force: true });
      const origRename = fs.renameSync;
      let injected = false;
      t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
        if (String(from) === pendingFile && !injected) {
          injected = true;
          writeFileSync(pendingFile, valid);
        }
        return origRename(from, to);
      });
      syncBuiltinESMExports();
      await reg2.handlers.get("turn_end")!({}, ctx);
      assert.equal(injected, true);
      assert.equal(readFileSync(pendingFile, "utf-8"), valid);
      assert.equal(reg2.sent.length, 0);
      await reg2.handlers.get("session_shutdown")!({}, undefined);
      await reg.handlers.get("session_shutdown")!({}, undefined);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("enforces pending ownership: protects live foreign owner, recovers dead/self/reused-PID pending, and handles session replacement", async (t) => {
    const records = captureLogs(t);
    const cwd = makeCwd();
    t.mock.method(process, "kill", (pid: number) => {
      if (pid !== process.pid) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
      return true;
    });
    try {
      const selfOwner = `${process.pid}:test-session`;
      const foreignOwner = `${process.pid}:other-session`;
      assert.equal(pendingOwnerIsClaimable({ nonce: "live", owner: foreignOwner, startToken: "proc:999999" }, selfOwner), false);
      assert.equal(pendingOwnerIsClaimable({ nonce: "reused", owner: foreignOwner, startToken: "proc:111111" }, selfOwner), true);
      assert.equal(pendingOwnerIsClaimable({ nonce: "dead", owner: "999999999:dead-session" }, selfOwner), true);
      assert.equal(pendingOwnerIsClaimable({ nonce: "mine", owner: selfOwner }, selfOwner), true);

      // Live foreign pending blocks dispatch even on fresh session & agent_settled (even when aged)
      const reg = register();
      const ctx = { ...makeCtx(cwd, { count: 0 }), isIdle: () => true };
      const foreign = JSON.stringify({ nonce: "foreign-live", owner: foreignOwner, startToken: "proc:999999" });
      writeFileSync(reloadPendingPath(cwd), foreign);
      utimesSync(reloadPendingPath(cwd), new Date(Date.now() - 600_000), new Date(Date.now() - 600_000));
      writeFileSync(reloadFlagPath(cwd), "nonce-behind-foreign");
      await reg.handlers.get("session_start")!({ reason: "startup" }, ctx);
      await reg.handlers.get("turn_end")!({}, ctx);
      await reg.handlers.get("agent_settled")!({ aborted: false }, ctx);
      assert.equal(reg.sent.length, 0);
      assert.equal(readFileSync(reloadPendingPath(cwd), "utf-8"), foreign);

      // Reused PID pending is reclaimed and completed
      rmSync(reloadFlagPath(cwd), { force: true });
      writeFileSync(reloadPendingPath(cwd), JSON.stringify({ nonce: "nonce-reused-pid", owner: foreignOwner, startToken: "proc:111111" }));
      await reg.handlers.get("turn_end")!({}, ctx);
      assert.equal(reg.sent.length, 1);
      await reg.commands.get("reload-flag")!("", ctx);
      await reg.handlers.get("session_start")!({ reason: "reload" }, ctx);
      assert.equal(readFileSync(reloadDonePath(cwd), "utf-8"), "nonce-reused-pid");
      assert.ok(records.some((line) => line.includes("reload_pending_pid_reused")));

      // Session replacement releases only its owner's pending record
      writeFileSync(reloadFlagPath(cwd), "departing");
      parkReloadNonce(cwd, selfOwner);
      await reg.handlers.get("session_shutdown")!({ reason: "new" }, ctx);
      assert.equal(existsSync(reloadPendingPath(cwd)), false);
      const next = makeCtx(cwd, { count: 0 }, "replacement");
      await runReloadFlagCommand(next);
      await reg.handlers.get("session_start")!({ reason: "reload" }, next);
      assert.equal(readFileSync(reloadDonePath(cwd), "utf8"), "departing");
      await reg.handlers.get("session_shutdown")!({}, undefined);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("backs off exponentially on persistent reload failures, resets backoff on new nonce, and preserves newer in-flight flags (#1091)", async (t) => {
    const records = captureLogs(t);
    const cwd = makeCwd();
    const reg = register();
    let now = 100_000;
    t.mock.method(Date, "now", () => now);
    t.after(async () => {
      t.mock.restoreAll();
      await reg.handlers.get("session_shutdown")!({}, undefined);
      rmSync(cwd, { recursive: true, force: true });
    });

    const ctx = { ...makeCtx(cwd, { count: 0 }), reload: async () => { throw new Error("refused"); } };
    await reg.handlers.get("session_start")!({ reason: "startup" }, ctx);
    writeFileSync(reloadFlagPath(cwd), "nonce-first");
    await reg.handlers.get("turn_end")!({}, ctx);
    await reg.commands.get("reload-flag")!("", ctx);

    // 1s backoff -> 2s backoff without spin logging
    const logsBefore = records.length;
    now += 500;
    await reg.handlers.get("turn_end")!({}, ctx);
    assert.equal(reg.sent.length, 1);
    assert.equal(records.length, logsBefore);
    now += 500;
    await reg.handlers.get("turn_end")!({}, ctx);
    assert.equal(reg.sent.length, 2);
    await reg.commands.get("reload-flag")!("", ctx);

    // New flag nonce resets backoff immediately
    now += 100;
    writeFileSync(reloadFlagPath(cwd), "nonce-second");
    await reg.handlers.get("turn_end")!({}, ctx);
    assert.equal(reg.sent.length, 3);

    // Flag written during in-flight reload causes done to end with newer nonce
    rmSync(reloadPendingPath(cwd), { force: true });
    writeFileSync(reloadFlagPath(cwd), "nonce-second");
    await reg.commands.get("reload-flag")!("", makeCtx(cwd, { count: 0 }));
    writeFileSync(reloadFlagPath(cwd), "nonce-newer");
    await reg.handlers.get("session_start")!({ reason: "reload" }, makeCtx(cwd, { count: 0 }));
    assert.equal(readFileSync(reloadDonePath(cwd), "utf-8"), "nonce-second");
    await reg.handlers.get("turn_end")!({}, makeCtx(cwd, { count: 0 }));
    await reg.commands.get("reload-flag")!("", makeCtx(cwd, { count: 0 }));
    await reg.handlers.get("session_start")!({ reason: "reload" }, makeCtx(cwd, { count: 0 }));
    assert.equal(readFileSync(reloadDonePath(cwd), "utf-8"), "nonce-newer");
  });

  test("defers mid-turn deploy while busy, bounds waitForIdle timeout, handles refused/silent reload, and self-heals unacked dispatch (#1438)", async (t) => {
    const prevLevel = process.env.PI_LOG_RELOAD_FLAG;
    process.env.PI_LOG_RELOAD_FLAG = "debug";
    clearLogLevelCache();
    const records = captureLogs(t);
    const cwd = makeCwd();
    const reg = register();
    let now = 400_000;
    t.mock.method(Date, "now", () => now);
    t.after(async () => {
      if (prevLevel === undefined) delete process.env.PI_LOG_RELOAD_FLAG;
      else process.env.PI_LOG_RELOAD_FLAG = prevLevel;
      clearLogLevelCache();
      t.mock.restoreAll();
      await reg.handlers.get("session_shutdown")!({}, undefined);
      rmSync(cwd, { recursive: true, force: true });
    });

    // Busy deferral until agent_settled
    let idle = false;
    const reloads = { count: 0 };
    const ctx = { ...makeCtx(cwd, reloads), isIdle: () => idle };
    await reg.handlers.get("session_start")!({ reason: "startup" }, ctx);
    writeFileSync(reloadFlagPath(cwd), "nonce-busy");
    await reg.handlers.get("turn_end")!({}, ctx);
    await reg.handlers.get("agent_end")!({}, ctx);
    assert.equal(reg.sent.length, 0);
    assert.equal(records.filter((l) => l.includes("reload_flag_deferred_busy")).length, 1);

    // Unacknowledged dispatch self-heals after RELOAD_DISPATCH_ACK_TIMEOUT_MS
    idle = true;
    await reg.handlers.get("agent_settled")!({ aborted: false }, ctx);
    assert.equal(reg.sent.length, 1);
    now += RELOAD_DISPATCH_ACK_TIMEOUT_MS - 1_000;
    await reg.handlers.get("agent_settled")!({ aborted: false }, ctx);
    assert.equal(reg.sent.length, 1);
    now += 1_000;
    await reg.handlers.get("agent_settled")!({ aborted: false }, ctx);
    assert.ok(records.some((l) => l.includes("reload_flag_dispatch_timeout")));
    now += 1_000;
    await reg.handlers.get("agent_settled")!({ aborted: false }, ctx);
    assert.equal(reg.sent.length, 2);

    // Silent non-shutdown ctx.reload() releases latch & retries after backoff (2s after prior timeout step)
    await reg.commands.get("reload-flag")!("", ctx);
    assert.ok(records.some((l) => l.includes("reload_flag_reload_did_not_complete")));
    now += 2_000;
    await reg.handlers.get("agent_settled")!({ aborted: false }, ctx);
    assert.equal(reg.sent.length, 3);

    // waitForIdle timeout & busy-after-wait abort cleanly
    const cwd2 = makeCwd();
    try {
      writeFileSync(reloadFlagPath(cwd2), "nonce-wait");
      const okTimeout = await runReloadFlagCommand({
        ...makeCtx(cwd2, { count: 0 }),
        waitForIdle: () => new Promise<void>(() => {}),
      }, { waitForIdleTimeoutMs: 20 });
      assert.equal(okTimeout, false);
      const okBusy = await runReloadFlagCommand({
        ...makeCtx(cwd2, { count: 0 }),
        waitForIdle: async () => {},
        isIdle: () => false,
      });
      assert.equal(okBusy, false);
    } finally {
      rmSync(cwd2, { recursive: true, force: true });
    }
  });

  test("ignores legacy .pi/tmp reload.flag (#1935)", async (t) => {
    const cwd = makeCwd();
    t.after(() => rmSync(cwd, { recursive: true, force: true }));

    assert.ok(reloadFlagPath(cwd).includes(`${path.sep}.pi${path.sep}run${path.sep}`));
    writeFileSync(legacyPath(cwd, "reload.flag"), "legacy-nonce");
    assert.equal(parkReloadNonce(cwd, "1:s"), null);
    assert.equal(existsSync(legacyPath(cwd, "reload.flag")), true);
  });

  test("publishes reload.done exclusively in .pi/run (#1935)", async (t) => {
    const cwd = makeCwd();
    const reg = register();
    t.after(async () => {
      await reg.handlers.get("session_shutdown")!({}, undefined);
      rmSync(cwd, { recursive: true, force: true });
    });

    const ctx = { ...makeCtx(cwd, { count: 0 }), isIdle: () => true };
    writeFileSync(reloadFlagPath(cwd), "run-nonce");
    await runReloadFlagCommand(ctx);
    assert.equal(JSON.parse(readFileSync(reloadPendingPath(cwd), "utf-8")).nonce, "run-nonce");
    await reg.handlers.get("session_start")!({ reason: "reload" }, ctx);
    assert.equal(readFileSync(reloadDonePath(cwd), "utf-8"), "run-nonce");
    assert.equal(existsSync(legacyPath(cwd, "reload.done")), false);
  });

  test("keeps idle turn_end tick to a single readdirSync on .pi/run (#1182)", async (t) => {
    const cwd = makeCwd();
    const reg = register();
    t.after(async () => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      await reg.handlers.get("session_shutdown")!({}, undefined);
      rmSync(cwd, { recursive: true, force: true });
    });

    const ctx = { ...makeCtx(cwd, { count: 0 }), isIdle: () => true };
    const readdirCalls: string[] = [];
    const existsCalls: string[] = [];
    const origReaddir = fs.readdirSync;
    const origExists = fs.existsSync;
    t.mock.method(fs, "readdirSync", (target: any, ...args: any[]) => {
      readdirCalls.push(String(target));
      return (origReaddir as any)(target, ...args);
    });
    t.mock.method(fs, "existsSync", (target: any) => {
      existsCalls.push(String(target));
      return origExists(target);
    });
    syncBuiltinESMExports();
    await reg.handlers.get("turn_end")!({}, ctx);
    assert.equal(readdirCalls.length, 1);
    assert.equal(readdirCalls[0], path.join(cwd, ".pi", "run"));
    assert.equal(existsCalls.length, 0);
  });

  test("ignores reload.flag in non-participant modes", async (t) => {
    const cwd = makeCwd();
    const reg = register();
    t.after(async () => {
      await reg.handlers.get("session_shutdown")!({}, undefined);
      rmSync(cwd, { recursive: true, force: true });
    });

    writeFileSync(reloadFlagPath(cwd), "nonce-protected");
    for (const mode of ["rpc", "print", "json"]) {
      const childCtx = { ...makeCtx(cwd, { count: 0 }, "child", mode), isIdle: () => true };
      await reg.handlers.get("agent_end")!({}, childCtx);
      await reg.handlers.get("agent_settled")!({ aborted: false }, childCtx);
    }
    assert.equal(reg.sent.length, 0);
  });
});

describe("isHandshakeParticipant & shouldSkipReloadFlag", () => {
  it("allows only interactive non-oneshot sessions to participate and skips headless rpc sessions", () => {
    assert.equal(isHandshakeParticipant("tui", ["node", "pi"]), true);
    assert.equal(isHandshakeParticipant("agent", ["node", "pi"]), true);
    for (const mode of ["print", "json", "rpc"]) assert.equal(isHandshakeParticipant(mode, ["node", "pi"]), false);
    assert.equal(isHandshakeParticipant("tui", ["node", "pi", "-p", "hi"]), false);
    assert.equal(isHandshakeParticipant("tui", ["node", "pi", "--mode", "json"]), false);

    assert.equal(shouldSkipReloadFlag(["node", "pi", "--mode", "rpc", "--coms"]), true);
    assert.equal(shouldSkipReloadFlag(["node", "pi", "--mode=rpc"]), true);
    assert.equal(shouldSkipReloadFlag(["node", "pi"]), false);
    assert.equal(shouldSkipReloadFlag(["node", "pi", "-p", "hi"]), false);
  });
});
