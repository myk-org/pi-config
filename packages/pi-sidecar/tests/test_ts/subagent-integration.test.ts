import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";

import { type AgentSession, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";

import {
  PiProviderRuntime,
  type CreatedRuntimeSession,
} from "../../src/provider-runtime.js";
import { SessionStore } from "../../src/sessions.js";
import { makeTempDir } from "./helpers/temp-dirs.js";

describe("subagent extension integration", () => {
  it("omits Vertex/Subagent extensions for default sessions (#1195)", async () => {
    const cwd = makeTempDir("sidecar-ext-default-");
    const faux = fauxProvider({ provider: "test-ext-default", models: [{ id: "local" }] });
    const runtime = await ModelRuntime.create({ modelsPath: null, authPath: join(cwd, "auth.json"), refreshOnCreate: false });
    let store: SessionStore | undefined;
    try {
      runtime.registerNativeProvider(faux.provider);
      const piRuntime = new PiProviderRuntime({ modelRuntime: runtime });
      let created: CreatedRuntimeSession | undefined;
      const origCreateSession = piRuntime.createSession.bind(piRuntime);
      piRuntime.createSession = async (input) => {
        created = await origCreateSession(input);
        return created;
      };
      store = new SessionStore({ runtime: piRuntime });
      await store.create({
        provider: "test-ext-default",
        model: "local",
        systemPrompt: "hi",
        cwd,
        agentDir: cwd,
      });
      const defaultSession = created!.session as AgentSession;
      const defaultExts = defaultSession.resourceLoader.getExtensions().extensions;
      assert.equal(defaultExts.length, 0, "default session must not load Vertex or Subagent extensions");
      assert.ok(!defaultSession.getActiveToolNames().includes("subagent"));
    } finally {
      try {
        await store?.disposeAll();
      } finally {
        try {
          await runtime.dispose();
        } finally {
          rmSync(cwd, { recursive: true, force: true });
        }
      }
    }
  });
});
