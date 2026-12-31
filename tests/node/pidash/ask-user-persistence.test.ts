/**
 * Verify ask_user / extension_ui_request persistence across session switches,
 * reloads, live age >10s, duplicate askId delivery, and ui-dismiss sync (#1331).
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as rootReact from "react";
import * as pidashReact from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import { act, createElement } from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import { createRoot, type Root } from "../../../extensions/pidash/pidash-ui/node_modules/react-dom/client.js";
import { useMessageHandler } from "../../../extensions/pidash/pidash-ui/src/hooks/useMessageHandler.ts";
import type { ChatMessage } from "../../../extensions/pidash/pidash-ui/src/types.ts";
import type { SessionInfo } from "../../../extensions/shared/types.ts";
import { installReactDomShim } from "./react-dom-shim.mjs";


const rootInternals = (rootReact as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
const pidashInternals = (pidashReact as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
for (const key of ["H", "A", "T"]) {
  Object.defineProperty(rootInternals, key, {
    configurable: true,
    get: () => pidashInternals[key],
    set: (value) => { pidashInternals[key] = value; },
  });
}

const mounted: Root[] = [];
afterEach(async () => {
  while (mounted.length) await act(async () => mounted.pop()!.unmount());
});

const notifications = {
  permission: "denied" as NotificationPermission,
  supported: false,
  preferences: { enabled: false, sound: false, sessionEnd: false, awaitingInput: false },
  setPreference: () => {},
  requestPermission: () => {},
} as any;

const session: SessionInfo = {
  sessionId: "s1",
  pid: 1,
  cwd: "/tmp/project",
  branch: "main",
  model: "m",
  startedAt: "now",
  lastActivity: 0,
  active: true,
};

async function mountHandler() {
  const { container } = installReactDomShim();
  let emit: (ev: any) => void = () => {};
  let latestMessages: ChatMessage[] = [];

  function Probe() {
    const state = useMessageHandler(
      (handler) => { emit = handler as any; return () => {}; },
      session,
      notifications,
      () => {},
    );
    latestMessages = state.messages;
    return null;
  }

  const root = createRoot(container);
  mounted.push(root);
  await act(async () => root.render(createElement(Probe)));
  return {
    emit: (ev: any) => emit(ev),
    messages: () => latestMessages,
  };
}

describe("useMessageHandler extension_ui_request persistence (#1331)", () => {
  it("renders a live extension_ui_request older than 10 seconds", async () => {
    const h = await mountHandler();

    await act(async () => {
      h.emit({ type: "replay_start" });
      h.emit({ type: "replay_end" });
      h.emit({
        type: "extension_ui_request",
        id: "ask-old",
        method: "select",
        title: "Deploy now?",
        options: ["Yes", "No"],
        timestamp: Date.now() - 60_000,
      });
    });

    assert.equal(h.messages().length, 1);
    assert.equal(h.messages()[0].className, "ask|ask-old|select|Yes|||No");
  });

  it("drops a stale extension_ui_request during historical replay", async () => {
    const h = await mountHandler();

    await act(async () => {
      h.emit({ type: "replay_start" });
      h.emit({
        type: "extension_ui_request",
        id: "ask-replay-stale",
        method: "confirm",
        title: "Old replay prompt",
        timestamp: Date.now() - 60_000,
      });
      h.emit({ type: "replay_end" });
    });

    assert.equal(h.messages().length, 0);
  });

  it("renders a post-replay active prompt with the same askId after replay_start clears prior session", async () => {
    const h = await mountHandler();

    await act(async () => {
      h.emit({
        type: "extension_ui_request",
        id: "ask-shared",
        method: "select",
        title: "Session A question",
        options: ["A"],
      });
    });

    await act(async () => {
      h.emit({ type: "replay_start" });
      h.emit({ type: "replay_end" });
      h.emit({
        type: "extension_ui_request",
        id: "ask-shared",
        method: "select",
        title: "Session B question",
        options: ["B"],
      });
    });

    assert.equal(h.messages().length, 1);
    assert.equal(h.messages()[0].text, "Session B question");
    assert.equal(h.messages()[0].className, "ask|ask-shared|select|B");
  });
});
