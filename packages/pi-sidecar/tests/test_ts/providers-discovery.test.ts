import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { PiProviderRuntime, SessionStore } from "../../src/sessions.js";
import { makeTempDir } from "./helpers/temp-dirs.js";

describe("SessionStore provider discovery", () => {
  let runtime: ModelRuntime;
  let store: SessionStore;
  const dir = makeTempDir("sidecar-providers-");
  before(async () => {
    runtime = await ModelRuntime.create({ modelsPath: null, authPath: join(dir, "auth.json"), refreshOnCreate: false });
    const extension = fauxProvider({ provider: "extension-exact_ID", models: [] });
    extension.provider.auth = { apiKey: { name: "secret-sentinel", resolve: async () => undefined } } as never; // pragma: allowlist secret — synthetic auth label
    runtime.registerNativeProvider(extension.provider);
    store = new SessionStore({ runtime: new PiProviderRuntime({ modelRuntime: runtime }) });
  });
  after(async () => {
    try {
      await store?.disposeAll();
    } finally {
      try {
        await runtime?.dispose();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("lists extension-registered IDs even with no models", async () => {
    const providers = await store.getProviders();
    assert.deepEqual(providers.find((p) => p.provider === "extension-exact_ID"),
      { provider: "extension-exact_ID", supportsSessionApiKey: true });
    assert.ok(!JSON.stringify(providers).includes("secret-sentinel"));
  });
});
