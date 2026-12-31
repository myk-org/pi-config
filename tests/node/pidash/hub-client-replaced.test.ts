/** A session moves to another hub while Pi runs. The hub clients are fakes: no socket, port or process. */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { it } from "node:test";
import { registerPidash } from "../../../extensions/pidash/pidash.js";
import { publishWsHubClient } from "../../../extensions/shared/session-bridge.js";
import type { WsHubClient } from "../../../extensions/shared/ws-hub-client.js";
import { settle } from "../helpers/hub-without-port.js";
import { stubFileSystem } from "../helpers/stub-file-system.js";

const SESSION = "sess-hub-replaced";

function fakeHubClient(connected: boolean) {
  const frames: any[] = [];
  const known: Record<string, unknown> = {
    isConnected: () => connected,
    getSessionId: () => SESSION,
    send: (frame: unknown) => { frames.push(frame); return true; },
  };
  // Everything else is a subscription that never fires; a "then" would turn the client into a promise that never ends.
  const client = new Proxy(known, { get: (target, key) => key === "then" ? undefined : target[key as string] ?? (() => () => {}) }) as unknown as WsHubClient;
  return { client, frames };
}

function createFakePi() {
  const events = new EventEmitter();
  const handlers = new EventEmitter();
  const known: Record<string, unknown> = {
    events: { on: (name: string, fn: () => void) => { events.on(name, fn); return () => events.off(name, fn); }, emit: (name: string, data: unknown) => events.emit(name, data) },
    on: (name: string, fn: () => void) => handlers.on(name, fn),
    getFlag: () => undefined,
  };
  const pi: any = new Proxy(known, { get: (target, key) => target[key as string] ?? (() => undefined) });
  const fire = async (name: string, event: unknown, ctx: unknown) => { for (const fn of handlers.listeners(name)) await fn(event, ctx); };
  return { pi, fire };
}

it("registers with the local hub after a remote hub that never answered", async (t) => {
  stubFileSystem(t);
  const refused = fakeHubClient(false);
  const local = fakeHubClient(true);
  let shared = refused.client;
  t.after(publishWsHubClient(() => shared, SESSION, undefined, async () => shared));
  const { pi, fire } = createFakePi();
  const ctx: any = {
    cwd: "/no-such-folder", mode: "tui", hasUI: true, isIdle: () => true, model: { id: "m", provider: "p", name: "M" },
    getContextUsage: () => ({ percent: 12 }),
    sessionManager: { getSessionId: () => SESSION, getSessionFile: () => undefined, getEntries: () => [], getLeafId: () => null, getEntryCount: () => 0 },
    ui: { notify() {}, setStatus() {}, setWidget() {}, setTitle() {} },
  };
  registerPidash(pi, {
    probeHealthFn: async () => true,
    fetchGitStatus: async () => ({ branch: "dev", dirty: false, changes: 0 }),
    fetchWorktreeSummary: async () => ({ worktreeCount: 0, worktreeDirtyCount: 0, inLinkedWorktree: false }),
    periodicStatusTickMs: 60_000,
  });
  t.after(() => fire("session_shutdown", { reason: "test" }, ctx));
  await fire("session_start", { reason: "startup" }, ctx);
  await settle();

  shared = local.client;
  pi.events.emit("ws-hub:client-ready", { sessionKey: SESSION, client: local.client, sessionId: SESSION });
  await settle();
  assert.equal(refused.frames.length, 0);
  assert.match(JSON.stringify(local.frames), /"type":"register"/, "PiDash does not know the session");
});
