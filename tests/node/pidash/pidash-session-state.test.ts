import { after, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import {
  createPidashSessionState,
  forwardBrowserUiResponse,
  processPiPendingUiEvent,
  type PiClient,
  registerPidashSession,
  snapshotPendingUiRequests,
} from "../../../scripts/pidash-session-state.ts";
import { stubFileSystem } from "../helpers/stub-file-system.ts";

// No logs on the disk and no `git` for the settings.
stubFileSystem({ mock, after });

function registration(overrides: Record<string, unknown> = {}) {
  return {
    type: "register",
    pid: 42,
    sessionId: "42:/project",
    cwd: "/project",
    activity: "working",
    activitySequence: 3,
    streaming: true,
    ...overrides,
  };
}

describe("pidash session registration", () => {
  it("matches a parent reported as pid and folder to its session, whichever registers first", () => {
    const updates: any[] = [];
    const state = createPidashSessionState(event => updates.push(event));
    const parent = registration({ sessionId: "main-1" });
    const peer = (sessionId: string) =>
      registration({ sessionId, pid: 43, supervisedPeer: true, parentSessionId: "42:/project" });

    state.register({}, peer("early"));
    state.register({}, registration({ sessionId: "in-container", container: true }));
    assert.equal(state.sessions.get("early")?.session.parentSessionId, "42:/project");

    state.register({}, parent);
    state.register({}, peer("late"));
    assert.equal(state.sessions.get("early")?.session.parentSessionId, "main-1");
    assert.equal(state.sessions.get("late")?.session.parentSessionId, "main-1");
    assert.ok(updates.some(update => update.type === "session_updated" && update.session.sessionId === "early"));
  });

  it("retains prompt state during a reconnect", () => {
    const updates: object[] = [];
    const state = createPidashSessionState(event => updates.push(event));
    const firstSocket = {};
    const replacementSocket = {};

    state.register(firstSocket, registration());
    state.register(replacementSocket, registration({
      activity: "waiting_for_input",
      activityBeforePrompt: "idle",
    }));

    const session = state.sessions.get("42:/project")?.session;
    assert.equal(session?.streaming, true);
    assert.equal(session?.activity, "waiting_for_input");
    assert.equal(session?.activityBeforePrompt, "idle");
    assert.equal(updates.length, 2);
  });

  it("ignores an old socket closing after its replacement connects", () => {
    const updates: any[] = [];
    const state = createPidashSessionState(event => updates.push(event));
    const oldSocket = {};
    const replacementSocket = {};
    const client = state.register(oldSocket, registration());
    state.register(replacementSocket, registration({
      activity: "waiting_for_input",
      activityBeforePrompt: "working",
    }));

    state.disconnect(client, oldSocket, "close");

    assert.equal(client.ws, replacementSocket);
    assert.equal(client.session.active, true);
    assert.equal(client.session.activity, "waiting_for_input");
    assert.equal(client.session.activityBeforePrompt, "working");
    assert.equal(updates.length, 2);
    assert.equal(updates.some(update => update.type === "session_updated"), false);
  });
});

describe("pidash server pending UI wiring (#1331)", () => {
  function liveClient(sessionId = "42:/project") {
    const state = createPidashSessionState(() => {});
    const sentToPi: string[] = [];
    const socket = { send: (msg: string) => sentToPi.push(msg) };
    const client = state.register(socket, registration({ sessionId }));
    client.replaying = false;
    return { client, sentToPi };
  }

  function uiRequest(id: string, method = "select", title = "Pick one") {
    const parsed = { type: "extension_ui_request", id, method, title, options: ["A", "B"] };
    return { parsed, raw: JSON.stringify(parsed) };
  }

  it("preserves pending prompts after forwarding extension_ui_response until ui-dismiss arrives", () => {
    const { client, sentToPi } = liveClient();
    const req = uiRequest("ask-reject", "select");
    processPiPendingUiEvent(client, req.parsed, req.raw, () => {});

    // Simulate a browser response that Pi rejects or has not yet accepted
    forwardBrowserUiResponse(client, {
      type: "extension_ui_response",
      sessionId: client.session.sessionId,
      id: "ask-reject",
      value: "Invalid",
    });

    assert.equal(sentToPi.length, 1);
    assert.deepEqual(snapshotPendingUiRequests(client), [req.raw]);

    // Only Pi's authoritative ui-dismiss clears the pending prompt
    const dismiss = { type: "ui-dismiss", id: "ask-reject" };
    processPiPendingUiEvent(client, dismiss, JSON.stringify(dismiss), () => {});
    assert.deepEqual(snapshotPendingUiRequests(client), []);
  });
});

const FOLDER = "/home/dev/project";
const MAIN = { pid: 100, cwd: FOLDER };
const PEER = { sessionId: "peer", pid: 7, cwd: "/home/dev/sandbox", supervisedPeer: true, container: true, parentSessionId: `100:${FOLDER}` };

function register(...sessions: object[]): (id: string) => string | undefined {
  const clients = new Map<string, PiClient>();
  for (const session of sessions) registerPidashSession(clients, { send() {} }, session, () => {});
  return (id) => clients.get(id)?.session.parentSessionId;
}

describe("parent of a peer that knows it by process id and folder", () => {
  const remote = { ...MAIN, sessionId: "main", remote: true, machine: "desk" };

  it("finds none when two remote sessions match, whoever connects first", () => {
    for (const machine of ["server", remote.machine]) {
      const other = { ...remote, sessionId: "other", machine };
      assert.equal(register(remote, other, PEER)("peer"), PEER.parentSessionId);
      assert.equal(register(remote, PEER, other)("peer"), PEER.parentSessionId);
    }
  });

  it("never takes another peer or a subagent", () => {
    assert.equal(register({ ...remote, supervisedPeer: true }, PEER)("peer"), PEER.parentSessionId);
    assert.equal(register({ ...remote, subagentChild: true }, PEER)("peer"), PEER.parentSessionId);
  });
});
