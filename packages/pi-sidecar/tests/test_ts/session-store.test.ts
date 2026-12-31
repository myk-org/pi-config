import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";

import {
  PiProviderRuntime,
  SessionStore,
  hasKnownPricing,
  type InternalRuntimeHandle,
} from "../../src/sessions.js";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { logger } from "../../src/logger.js";
import {
  InMemoryProviderRuntime,
  type InMemoryProviderRuntimeOptions,
} from "./helpers/in-memory-runtime.js";
import { makeTempDir } from "./helpers/temp-dirs.js";

/**
 * Unit tests for SessionStore lifecycle (refresh / catalog / status / concurrency).
 *
 * Driven through the injected in-memory ProviderRuntime adapter — never creates
 * a real AgentSessionRuntime (except the explicit PiProviderRuntime shutdown test).
 */

function createTestStore(options: InMemoryProviderRuntimeOptions = {}): {
  store: SessionStore;
  runtime: InMemoryProviderRuntime;
} {
  const runtime = new InMemoryProviderRuntime(options);
  const store = new SessionStore({ runtime });
  return { store, runtime };
}

describe("SessionStore (in-memory runtime adapter)", () => {
  it("create() rejects HEADLESS_EXCLUDED_PROVIDERS (e.g. github-copilot)", async () => {
    const { store } = createTestStore();
    await assert.rejects(
      () =>
        store.create({
          provider: "github-copilot",
          model: "gpt-4.1",
          systemPrompt: "test",
          cwd: "/tmp",
        }),
      /requires interactive browser OAuth/,
    );
  });

  it("starts the internal runtime again after a failed start", async () => {
    let starts = 0;
    const runtime = new PiProviderRuntime({
      agentDir: "/nonexistent/sidecar-retry",
      createInternalRuntime: async () => {
        starts++;
        if (starts === 1) throw new Error("temporary failure");
        const modelRuntime = { getAvailableSnapshot: () => [], getProviders: () => [] };
        return { dispose: async () => {}, diagnostics: [], takeUnreportedDiagnostics: () => [], services: { modelRuntime } } as never;
      },
    });
    await assert.rejects(Promise.all([runtime.getProviders(), runtime.getProviders()]), /temporary failure/);
    assert.deepEqual(await runtime.getProviders(), []);
    assert.equal(starts, 2);
  });

  it("disposeAll() disposes a runtime created while shutdown awaits runtimeInit", async () => {
    let runtimeDisposed = false;
    let modelRuntimeDisposed = false;
    let releaseInit!: (handle: InternalRuntimeHandle) => void;
    const initGate = new Promise<InternalRuntimeHandle>((resolve) => {
      releaseInit = resolve;
    });

    const piRuntime = new PiProviderRuntime({
      createInternalRuntime: () => initGate,
    });
    const store = new SessionStore({ runtime: piRuntime });

    const pendingProviders = store.getProviders();
    const disposePromise = store.disposeAll();
    assert.equal(store.disposed, true);

    const dir = makeTempDir("sidecar-init-dispose-");
    let modelRuntime: ModelRuntime | undefined;
    try {
      modelRuntime = await ModelRuntime.create({ modelsPath: null, authPath: join(dir, "auth.json"), refreshOnCreate: false });
      const origDispose = modelRuntime.dispose.bind(modelRuntime);
      modelRuntime.dispose = async () => {
        modelRuntimeDisposed = true;
        await origDispose();
      };
      releaseInit({
        services: { modelRuntime },
        diagnostics: [],
        takeUnreportedDiagnostics: () => [],
        dispose: async () => {
          runtimeDisposed = true;
        },
      });

      await disposePromise;
      await assert.rejects(pendingProviders, (err: any) => err?.statusCode === 503);
      assert.equal(runtimeDisposed, true, "runtime created during awaited init must be disposed");
      assert.equal(modelRuntimeDisposed, true, "owned ModelRuntime created during awaited init must be disposed");
    } finally {
      try {
        await modelRuntime?.dispose();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("disposeAll() still drains transcript writes when runtime disposal rejects", async () => {
    const dir = makeTempDir("sidecar-dispose-drain-");
    const savedDir = process.env.PI_SIDECAR_TRANSCRIPTS_DIR;
    const savedRec = process.env.RECORD_TRANSCRIPTS;
    const origError = logger.error;
    const errorLogs: string[] = [];
    logger.error = (...args: unknown[]) => {
      errorLogs.push(args.map(String).join(" "));
    };
    process.env.PI_SIDECAR_TRANSCRIPTS_DIR = dir;
    process.env.RECORD_TRANSCRIPTS = "1";
    try {
      let emit: (event: unknown) => void = () => {};
      const { store } = createTestStore({
        ready: true,
        allowAnyModel: true,
        sessionFactory: () => ({
          subscribe: (cb: (event: unknown) => void) => {
            emit = cb;
            return () => {};
          },
          prompt: async () => {
            emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "ok" } });
            emit({
              type: "agent_end",
              messages: [
                { role: "user", content: [{ type: "text", text: "hi" }] },
                { role: "assistant", content: [{ type: "text", text: "ok" }], usage: { input: 2, output: 1 }, stopReason: "end_turn" },
              ],
            });
          },
          dispose: () => {},
          abort: async () => {},
        }),
        onDispose: async () => {
          throw new Error("synthetic runtime dispose failure");
        },
      });
      const id = await store.create({
        provider: "test",
        model: "test",
        systemPrompt: "dispose drain test",
        cwd: "/tmp",
      });
      await store.prompt(id, "hi");
      await store.disposeAll();
      assert.ok(existsSync(join(dir, `${id}.jsonl`)), "transcript write must drain even when runtime.dispose() rejects");
      assert.ok(
        errorLogs.some((line) => line.includes("RUNTIME_DISPOSE_FAILED")),
        "runtime dispose failure must be logged",
      );
    } finally {
      logger.error = origError;
      if (savedDir === undefined) delete process.env.PI_SIDECAR_TRANSCRIPTS_DIR;
      else process.env.PI_SIDECAR_TRANSCRIPTS_DIR = savedDir;
      if (savedRec === undefined) delete process.env.RECORD_TRANSCRIPTS;
      else process.env.RECORD_TRANSCRIPTS = savedRec;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /**
   * Drives prompt() over an in-memory session that reports `reportedTotal` as the
   * turn cost, so cost and token assertions can live in separate tests.
   */
  const promptWithReportedCost = async (pricingKnown: boolean, reportedTotal: number | null, totalFromProvider?: boolean) => {
    let emit: (event: unknown) => void = () => {};
    const { store } = createTestStore({
      ready: true,
      allowAnyModel: true,
      sessionFactory: () => ({
        session: {
          subscribe: (cb: (event: unknown) => void) => {
            emit = cb;
            return () => {};
          },
          prompt: async () => {
            emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "done" } });
            emit({
              type: "agent_end",
              messages: [{
                role: "assistant",
                content: [{ type: "text", text: "done" }],
                usage: { input: 10, output: 4, cacheRead: 3, cacheWrite: 2, cost: reportedTotal == null ? undefined : { total: reportedTotal, totalFromProvider } },
              }],
            });
          },
          dispose: () => {},
          abort: async () => {},
        },
        pricingKnown,
      }),
    });
    const id = await store.create({
      provider: "test",
      model: "test",
      systemPrompt: "pricing test",
      cwd: "/tmp/job-pricing",
    });
    return await store.prompt(id, "hi") as {
      usage: { input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number; cost_usd: number | null; cost_partial: boolean };
    };
  };

  /**
   * A model resolved from a key-scoped listing carries zero prices, which Pi
   * means as "unknown pricing" rather than "free". Reporting that $0 makes
   * unknown spend look free to consumers (example-repo), so usage.cost_usd must stay
   * null instead of accumulating a numeric zero.
   *
   * A provider can still report a real turn cost for such a model, so a
   * *positive* total must always be kept. Token accounting is independent of
   * pricing: withholding an unknown cost must not disturb the token counts.
   */
  it("prompt() distinguishes unknown pricing from a reported zero while keeping token counts intact", async () => {
    const priced = await promptWithReportedCost(true, 0.42);
    assert.equal(priced.usage.cost_usd, 0.42, "a priced model reports its cost");

    const pricedFree = await promptWithReportedCost(true, 0);
    assert.equal(pricedFree.usage.cost_usd, 0, "a priced model reporting zero is genuinely free");
    assert.equal(pricedFree.usage.cost_partial, false, "a priced model has no unknown turns to withhold");

    const unknownZero = await promptWithReportedCost(false, 0);
    assert.equal(unknownZero.usage.cost_usd, null, "unknown pricing must stay null, not report as free");

    const unknownReal = await promptWithReportedCost(false, 1.75);
    assert.equal(
      unknownReal.usage.cost_usd,
      1.75,
      "a driver-reported positive cost must survive even when catalog pricing is unknown",
    );

    for (const pricingKnown of [true, false]) {
      const result = await promptWithReportedCost(pricingKnown, 0);
      assert.equal(result.usage.input_tokens, 10, `input tokens intact (pricingKnown=${pricingKnown})`);
      assert.equal(result.usage.output_tokens, 4, `output tokens intact (pricingKnown=${pricingKnown})`);
      assert.equal(result.usage.cache_read_tokens, 3, `cache reads intact (pricingKnown=${pricingKnown})`);
      assert.equal(result.usage.cache_write_tokens, 2, `cache writes intact (pricingKnown=${pricingKnown})`);
    }
  });

  /**
   * A prompt can mix a turn whose cost the driver reported with a turn whose zero
   * report means unknowable (or a turn that omits cost entirely). The accumulated
   * amount is then a floor, not a total, and `cost_partial` must say so rather
   * than let a partial figure read as complete.
   */
  it("prompt() flags a cost as partial when an unknown turn reports zero or no cost at all", async () => {
    for (const unknownTurn of [
      { usage: { input: 5, output: 2, cost: { total: 0 } } },
      { usage: { input: 5, output: 2 } },
    ]) {
      let emit: (event: unknown) => void = () => {};
      const { store } = createTestStore({
        ready: true,
        allowAnyModel: true,
        sessionFactory: () => ({
          session: {
            subscribe: (cb: (event: unknown) => void) => {
              emit = cb;
              return () => {};
            },
            prompt: async () => {
              emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "a" } });
              emit({ type: "agent_end", messages: [
                { role: "assistant", content: [{ type: "text", text: "a" }], usage: { input: 5, output: 2, cost: { total: 2.5 } } },
                { role: "assistant", content: [{ type: "text", text: "b" }], ...unknownTurn },
              ] });
            },
            dispose: () => {},
            abort: async () => {},
          },
          pricingKnown: false,
        }),
      });
      const id = await store.create({
        provider: "test",
        model: "test",
        systemPrompt: "partial cost test",
        cwd: "/tmp/job-pricing",
      });
      const result = await store.prompt(id, "hi") as { usage: { cost_usd: number | null; cost_partial: boolean } };
      assert.equal(result.usage.cost_usd, 2.5, "the reported amount is kept");
      assert.equal(result.usage.cost_partial, true, "an unknown turn makes the total a lower bound");
    }
  });

  /** Find a catalog model matching a predicate across all builtin providers. */
  function findCatalogModel(predicate: (prices: number[]) => boolean) {
    return builtinProviders()
      .flatMap((provider) => provider.getModels().map((model) => ({ provider: provider.id, model })))
      .find(({ model }) => predicate(Object.values(model.cost ?? {})));
  }

  /**
   * An unmarked all-zero cost is authoritative only when pi-ai's generated
   * catalog declares that model free. Pi's provider composer fills a models.json
   * definition that omits `cost` with zeros and marks nothing, so an unmarked
   * zero cost with no catalog entry behind it is unknown spend, not free spend.
   * Sharing a free catalog model's provider and id is not evidence of anything:
   * the catalog check also verifies the model still points at the catalog's api
   * and endpoint, and a zero-filled cost must never stand in for a catalog price
   * the catalog publishes as non-zero.
   */
  it("hasKnownPricing() accepts an all-zero cost only from the generated catalog it still matches", () => {
    const catalogFree = findCatalogModel((prices) => prices.length > 0 && prices.every((value) => value === 0));
    assert.ok(catalogFree, "pi-ai ships at least one genuinely free catalog model");
    assert.equal(
      hasKnownPricing({
        provider: catalogFree.provider,
        id: catalogFree.model.id,
        api: catalogFree.model.api,
        baseUrl: catalogFree.model.baseUrl,
        cost: catalogFree.model.cost,
      }),
      true,
      "a catalog free model, as the runtime resolves it, is a known $0",
    );
    const { provider: providerId, model } = catalogFree;
    assert.equal(
      hasKnownPricing({
        provider: providerId,
        id: model.id,
        api: model.api,
        baseUrl: "https://some-other-gateway.example/v1",
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      }),
      false,
      "an unpriced override repointing the model at another endpoint is a different price source",
    );
    assert.equal(
      hasKnownPricing({ provider: providerId, id: model.id, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }),
      false,
      "without the api and endpoint, the identifier alone is not proof of provenance",
    );

    const priced = findCatalogModel((prices) => prices.some((value) => value > 0));
    assert.ok(priced, "pi-ai ships priced models");
    assert.equal(
      hasKnownPricing({
        provider: priced.provider,
        id: priced.model.id,
        api: priced.model.api,
        baseUrl: priced.model.baseUrl,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      }),
      false,
      "a zero-filled cost must never stand in for a catalog price the catalog publishes as non-zero",
    );

    assert.equal(
      hasKnownPricing({
        provider: "my-custom-gateway",
        id: "some-model",
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      }),
      false,
      "a models.json / custom-provider model with Pi-supplied zeros is unknown, not free",
    );
    assert.equal(
      hasKnownPricing({
        provider: "my-custom-gateway",
        id: "some-model",
        cost: { input: 2, output: 6, cacheRead: 0, cacheWrite: 0 },
      }),
      true,
      "a positive component is authoritative on its own, regardless of catalog membership",
    );
  });
});
