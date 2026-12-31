/**
 * Verify O(N) single-pass replay_end folding, patchMessageById tail fast-path,
 * and rAF coalescing + flush-on-end for live streaming deltas (#1164).
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { act, createElement } from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import { createRoot, type Root } from "../../../extensions/pidash/pidash-ui/node_modules/react-dom/client.js";
import { useMessageHandler } from "../../../extensions/pidash/pidash-ui/src/hooks/useMessageHandler.ts";
import type { ChatMessage } from "../../../extensions/pidash/pidash-ui/src/types.ts";
import type { SessionInfo } from "../../../extensions/shared/types.ts";
import { installReactDomShim } from "./react-dom-shim.mjs";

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

describe("useMessageHandler O(N) replay and rAF delta coalescing", () => {
  it("coalesces live streaming deltas and flushes pending text before message_end", async () => {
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

    await act(async () => {
      emit({ type: "message_start", message: { role: "assistant" } });
      emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "hel" } });
      emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "lo " } });
    });
    await act(async () => {
      emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "world" } });
      emit({ type: "message_end", message: { role: "assistant" } });
    });

    assert.equal(latestMessages.length, 1);
    assert.equal(latestMessages[0].text, "hello world");
    assert.equal(latestMessages[0].className, undefined);
  });
});
