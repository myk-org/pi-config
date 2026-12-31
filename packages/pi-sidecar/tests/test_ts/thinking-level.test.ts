/**
 * Focused unit & in-process integration tests for configurable `thinking_level`
 * on `POST /sessions` and `reasoning: boolean` on `GET /models` &
 * `POST /models/for-api-key` (#1715).
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  PiProviderRuntime,
  SessionStore,
  type BackupFailoverConfig,
  type BackupModelCandidate,
  type CreatedRuntimeSession,
  type ProviderRuntime,
  type SavedThinkingLevel,
  type SidecarBackupFailoverInput,
  type StoredSession,
} from "../../src/sessions.js";
import { createRequestHandler } from "../../src/request-handler.js";
import { InMemoryProviderRuntime } from "./helpers/in-memory-runtime.js";
import { invoke, type RequestHandler } from "./helpers/invoke-handler.js";

function makeInMemoryHandler(runtime: InMemoryProviderRuntime): {
  store: SessionStore;
  handler: RequestHandler;
} {
  const store = new SessionStore({ runtime });
  const handler = createRequestHandler({
    store,
    isDraining: () => false,
    getTrustBindHost: () => "127.0.0.1",
    beginRequest: () => {},
    endRequest: () => {},
  });
  return { store, handler };
}

describe("POST /sessions thinking_level validation & clamping (in-memory)", () => {
  it("rejects non-string and unknown thinking_level values with HTTP 400", async () => {
    const runtime = new InMemoryProviderRuntime({ ready: true });
    const { store, handler } = makeInMemoryHandler(runtime);
    try {
      for (const bad of [null, 123, true, false, ["high"], { level: "high" }, "", "   ", "HIGH", " medium ", "ultra", "none"]) {
        const res = await invoke(handler, {
          method: "POST",
          url: "/sessions",
          headers: { "content-type": "application/json" },
          body: {
            provider: "google",
            model: "gemini-2.5-flash",
            system_prompt: "hi",
            thinking_level: bad,
          },
        });
        assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(bad)}`);
        assert.match(res.json.error, /thinking_level/);
      }
      assert.equal(store.count(), 0);

      // The same validation applies on the direct SessionStore.create path.
      await assert.rejects(
        () =>
          store.create({
            provider: "google",
            model: "gemini-2.5-flash",
            systemPrompt: "hi",
            cwd: "/tmp",
            thinkingLevel: "extreme" as SavedThinkingLevel,
          }),
        (err: any) => err?.statusCode === 400 && /thinking_level/.test(err?.message ?? ""),
      );
      assert.equal(store.count(), 0);
    } finally {
      await store.disposeAll();
    }
  });

  it("clamps thinking_level to what the model supports (non-reasoning → off, capped map → high)", async () => {
    const cases: Array<{
      model: { id: string; name: string; reasoning: boolean; thinkingLevelMap?: Record<string, string | null> };
      requests: string[];
      expected: string;
    }> = [
      {
        model: { id: "plain-chat", name: "Plain Chat", reasoning: false },
        requests: ["high"],
        expected: "off",
      },
      {
        model: {
          id: "capped-reasoner",
          name: "Capped Reasoner",
          reasoning: true,
          thinkingLevelMap: { off: "off", low: "low", medium: "medium", high: "high" },
        },
        requests: ["xhigh", "max"],
        expected: "high",
      },
    ];
    for (const { model, requests, expected } of cases) {
      const runtime = new InMemoryProviderRuntime({
        ready: true,
        available: [{ ...model, provider: "google" }],
      });
      const { store, handler } = makeInMemoryHandler(runtime);
      try {
        for (const requested of requests) {
          const res = await invoke(handler, {
            method: "POST",
            url: "/sessions",
            headers: { "content-type": "application/json" },
            body: {
              provider: "google",
              model: model.id,
              system_prompt: "hi",
              thinking_level: requested,
            },
          });
          assert.equal(res.status, 201, `expected 201 for ${model.id} + ${requested}: ${res.body}`);
          assert.equal(res.json.thinking_level, expected);
          assert.equal(store.getThinkingLevel(res.json.session_id), expected);
        }
      } finally {
        await store.disposeAll();
      }
    }
  });
});

describe("Qodo regressions: refresh reasoning, manifest thinkingLevelMap, and failover thinking", () => {
  /**
   * StoredSession double for backup-failover tests: the session fails with a
   * 503 on the listed model ids (optionally emitting preFailEvents first) and
   * otherwise succeeds with successText.
   */
  function makeFailoverSession(options: {
    initialModel: BackupModelCandidate;
    initialLevel: SavedThinkingLevel;
    failsOn: string[];
    preFailEvents?: unknown[];
    successText: string;
    onSetThinkingLevel?: (model: BackupModelCandidate, level: string) => void;
  }): StoredSession {
    let currentModel = options.initialModel;
    let currentLevel = options.initialLevel;
    let listeners: Array<(event: any) => void> = [];
    return {
      get model() {
        return currentModel as any;
      },
      get thinkingLevel() {
        return currentLevel;
      },
      setModel: async (m: any) => {
        currentModel = m;
      },
      setThinkingLevel: (lvl: any) => {
        currentLevel = lvl;
        options.onSetThinkingLevel?.(currentModel, String(lvl));
      },
      subscribe: (cb: any) => {
        listeners.push(cb);
        return () => {
          listeners = listeners.filter((l) => l !== cb);
        };
      },
      prompt: async () => {
        if (options.failsOn.includes(currentModel.id)) {
          for (const l of listeners) for (const e of options.preFailEvents ?? []) l(e);
          throw new Error("HTTP 503 service unavailable");
        }
        for (const l of listeners) {
          l({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: options.successText } });
          l({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: options.successText }], stopReason: "stop" }] });
        }
      },
      abort: async () => {},
      dispose: () => {},
    };
  }

  /** SessionStore over a ProviderRuntime that delegates failover selection to a real PiProviderRuntime. */
  function makeFailoverStore(
    available: BackupModelCandidate[],
    session: StoredSession,
    primary: BackupModelCandidate,
    initialLevel: SavedThinkingLevel,
  ): SessionStore {
    const backupModels = available.filter((m) => m !== primary).map((m) => `${m.provider}/${m.id}`);
    const config: BackupFailoverConfig = { enabled: true, backupModels, cooldownMinutes: 10 };
    const realRuntime = new PiProviderRuntime({ backupFailoverConfig: config });
    const registry = {
      getAvailable: () => available,
      find: (p: string, id: string) => available.find((m) => m.provider === p && m.id === id),
    };
    const runtime: ProviderRuntime = {
      ready: true,
      discoveryError: null,
      getBackupFailoverConfig: () => realRuntime.getBackupFailoverConfig(),
      selectBackupModelForSession: (input: SidecarBackupFailoverInput) =>
        realRuntime.selectBackupModelForSession({ ...input, modelRegistry: registry }),
      getProviders: async () => [],
      getModels: async () => [],
      refreshModels: async () => [],
      getProviderStatus: async (provider) => ({
        provider,
        registered: true,
        modelCount: available.length,
        supportsSessionApiKey: true,
        authStatus: null,
        authCheck: null,
      }),
      getModelsForApiKey: async () => ({ models: [], modelListingSupported: false }),
      createSession: async (): Promise<CreatedRuntimeSession> => ({
        session,
        pricingKnown: true,
        customToolNames: [],
        modelRegistry: registry,
        primaryModel: primary,
        thinkingLevel: initialLevel,
      }),
      dispose: async () => {
        await realRuntime.dispose();
      },
    };
    return new SessionStore({ runtime });
  }

  it("preserves original requested thinkingLevel across multi-hop backup failover through a non-reasoning backup", async () => {
    const primary: BackupModelCandidate = { provider: "p", id: "primary-reasoner", contextWindow: 200_000, reasoning: true };
    const backup1: BackupModelCandidate = { provider: "p", id: "backup-plain", contextWindow: 200_000, reasoning: false };
    const backup2: BackupModelCandidate = { provider: "p", id: "backup-reasoner", contextWindow: 200_000, reasoning: true };
    const observedLevels: Array<{ model: string; level: string }> = [];
    const session = makeFailoverSession({
      initialModel: primary,
      initialLevel: "high",
      failsOn: ["primary-reasoner", "backup-plain"],
      successText: "ok",
      onSetThinkingLevel: (m, level) => observedLevels.push({ model: m.id, level }),
    });
    const store = makeFailoverStore([primary, backup1, backup2], session, primary, "high");
    try {
      const id = await store.create({
        provider: "p",
        model: "primary-reasoner",
        systemPrompt: "hi",
        cwd: "/tmp",
        thinkingLevel: "high",
        backupModels: ["p/backup-plain", "p/backup-reasoner"],
      });
      const result = await store.prompt(id, "hello");
      assert.equal(result.text, "ok");
      assert.equal(result.model, "backup-reasoner");
      assert.deepEqual(observedLevels, [
        { model: "backup-plain", level: "off" },
        { model: "backup-reasoner", level: "high" },
      ]);
    } finally {
      await store.disposeAll();
    }
  });
});
