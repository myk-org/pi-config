import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  SessionStore,
} from "../../src/sessions.js";
import { isPrivateDir } from "../../src/provider-runtime.js";
import { createLogger } from "../../src/logger.js";
import { makeTempDir } from "./helpers/temp-dirs.js";

const log = createLogger("agent-dir-config-test");

/** Write a models.json defining one offline fake provider (unroutable loopback baseUrl). */
function writeModelsJson(dir: string, providerId: string, modelId: string): void {
  writeFileSync(
    join(dir, "models.json"),
    JSON.stringify({
      providers: {
        [providerId]: {
          baseUrl: "http://127.0.0.1:9/v1",
          api: "openai-completions",
          apiKey: "test-key-902", // pragma: allowlist secret — synthetic test credential
          models: [{ id: modelId, name: `${providerId} model` }],
        },
      },
    }),
  );
  log.debug("fixture models.json written", { dir, providerId });
}

/**
 * Write a minimal extension under `<dir>/extensions/<extName>/index.ts` that registers
 * one provider via the extension API. Loading (or not loading) this extension is the
 * externally observable signal for both resource loading (which agent dir was used) and
 * settings seeding (the `extensions` pattern in the settings snapshot can disable it).
 */
function writeProviderExtension(dir: string, extName: string, providerId: string, modelId: string): void {
  const extDir = join(dir, "extensions", extName);
  mkdirSync(extDir, { recursive: true });
  writeFileSync(
    join(extDir, "index.ts"),
    `export default function (pi: { registerProvider: (id: string, config: unknown) => void }) {
  pi.registerProvider(${JSON.stringify(providerId)}, {
    baseUrl: "http://127.0.0.1:9/v1",
    api: "openai-completions",
    apiKey: "test-key-902", // pragma: allowlist secret — synthetic test credential
    models: [{ id: ${JSON.stringify(modelId)}, name: "Ext Model" }],
  });
}
`,
  );
  log.debug("fixture provider extension written", { dir, extName, providerId });
}

describe("isPrivateDir", () => {
  it("accepts only a folder that no other user can have written to", () => {
    const dir = (uid: number, mode: number, isDirectory = true) => ({ uid, mode, isDirectory: () => isDirectory });
    assert.equal(isPrivateDir(dir(1000, 0o40700), 1000), true);
    assert.equal(isPrivateDir(dir(0, 0o40755), 1000), true, "a folder root prepared");
    assert.equal(isPrivateDir(dir(1001, 0o40700), 1000), false, "another user's folder");
    assert.equal(isPrivateDir(dir(1000, 0o40770), 1000), false, "group may write");
    assert.equal(isPrivateDir(dir(1000, 0o41777), 1000), false, "everyone may write");
    assert.equal(isPrivateDir(dir(1000, 0o120777, false), 1000), false, "a link");
    assert.equal(isPrivateDir(dir(0, 0o40700), undefined), false, "owner cannot be checked");
  });
});

describe("SessionStore settings come from a startup snapshot of the deployment dir", { concurrency: false }, () => {
  let offline: string | undefined;

  before(() => {
    offline = process.env.PI_OFFLINE;
    process.env.PI_OFFLINE = "1";
  });
  after(() => {
    if (offline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = offline;
  });

  /**
   * Extension directory name shared by the deployment and request dirs, so one
   * settings pattern (`-extensions/<EXT>/index.ts`, resolved against the session
   * loader's agent dir) deterministically disables it while the permissive
   * `{"extensions": []}` in the request dir's own settings.json would enable it.
   */
  const EXT_NAME = "settings-snapshot-ext";

  it("per-request agent_dir drives resource loading, not session settings", async () => {
    log.debug("testing that a per-request agent_dir loads its resources but not its settings");
    const deployDir = makeTempDir("sidecar-snapshot-deploy-");
    const requestDir = makeTempDir("sidecar-snapshot-request-");
    const cwd = makeTempDir("sidecar-snapshot-cwd-");
    try {
      writeModelsJson(deployDir, "snapshot-deploy-prov", "snapshot-deploy-model");
      // Deployment snapshot disables the extension; the request dir's own settings.json
      // would allow it. If session settings came from the request dir, the extension
      // would load and its provider would register on the shared runtime.
      writeFileSync(join(deployDir, "settings.json"), JSON.stringify({ extensions: [`-extensions/${EXT_NAME}/index.ts`] }));
      writeProviderExtension(requestDir, EXT_NAME, "snapshot-req-ext-prov", "snapshot-req-ext-model");
      writeFileSync(join(requestDir, "settings.json"), JSON.stringify({ extensions: [] }));

      const store = new SessionStore({ agentDir: deployDir });
      try {
        const sessionId = await store.create({
          provider: "snapshot-deploy-prov",
          model: "snapshot-deploy-model",
          systemPrompt: "test",
          cwd,
          agentDir: requestDir,
        });
        assert.ok(sessionId, "store.create() with a per-request agent_dir should succeed");
        const providers = await store.getProviders();
        assert.ok(
          !providers.some((p) => p.provider === "snapshot-req-ext-prov"),
          "session settings must come from the deployment snapshot, not the per-request agent_dir",
        );
      } finally {
        await store.disposeAll();
      }
    } finally {
      rmSync(deployDir, { recursive: true, force: true });
      rmSync(requestDir, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
