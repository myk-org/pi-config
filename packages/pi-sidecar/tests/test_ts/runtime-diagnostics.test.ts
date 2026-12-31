import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  AgentSessionRuntime,
  SessionManager,
  type AgentSession,
  type AgentSessionServices,
} from "@earendil-works/pi-coding-agent";

import { logger } from "../../src/logger.js";
import {
  createApiKeyRedactor,
  logUnreportedRuntimeDiagnostics,
  redactDiagnosticSecrets,
} from "../../src/sessions.js";

function stubLogger(): {
  calls: { level: "debug" | "info" | "warn" | "error"; args: unknown[] }[];
  restore: () => void;
} {
  const orig = {
    debug: logger.debug,
    info: logger.info,
    warn: logger.warn,
    error: logger.error,
  };
  const calls: { level: "debug" | "info" | "warn" | "error"; args: unknown[] }[] = [];
  logger.debug = (...args: unknown[]) => {
    calls.push({ level: "debug", args });
  };
  logger.info = (...args: unknown[]) => {
    calls.push({ level: "info", args });
  };
  logger.warn = (...args: unknown[]) => {
    calls.push({ level: "warn", args });
  };
  logger.error = (...args: unknown[]) => {
    calls.push({ level: "error", args });
  };
  return {
    calls,
    restore: () => {
      logger.debug = orig.debug;
      logger.info = orig.info;
      logger.warn = orig.warn;
      logger.error = orig.error;
    },
  };
}

function diagnosticCalls(
  calls: { level: "debug" | "info" | "warn" | "error"; args: unknown[] }[],
): { level: "debug" | "info" | "warn" | "error"; line: string }[] {
  return calls
    .filter(
      (c) =>
        typeof c.args[0] === "string" &&
        c.args[0].startsWith("[sidecar] INTERNAL_RUNTIME_DIAGNOSTIC:"),
    )
    .map((c) => ({ level: c.level, line: c.args[0] as string }));
}

function makeStubSession(): AgentSession {
  return {
    sessionFile: undefined,
    sessionManager: SessionManager.inMemory("/tmp"),
    extensionRunner: { hasHandlers: () => false, emit: async () => undefined },
    abort: async () => {},
    dispose: () => {},
  } as unknown as AgentSession;
}

function makeStubServices(): AgentSessionServices {
  return {
    cwd: "/tmp",
    agentDir: "/tmp",
  } as unknown as AgentSessionServices;
}

describe("logUnreportedRuntimeDiagnostics", () => {
  it("redacts secrets and omits oversized diagnostic messages", () => {
    const secret = "sk-test/diag+secret 1312"; // pragma: allowlist secret — synthetic test credential
    const encoded = encodeURIComponent(secret);
    assert.notEqual(encoded, secret);
    const oversized = `prefix ${secret} ${"x".repeat(20_000)}`;
    const runtime = new AgentSessionRuntime(
      makeStubSession(),
      makeStubServices(),
      async () => {
        throw new Error("not expected");
      },
      [
        { type: "error", message: `Upstream error with ${secret} and ${encoded}` },
        { type: "warning", message: oversized },
      ],
    );

    const stub = stubLogger();
    try {
      const count = logUnreportedRuntimeDiagnostics(runtime, createApiKeyRedactor(secret));
      assert.equal(count, 2);
      const logged = diagnosticCalls(stub.calls);
      assert.equal(logged.length, 2);
      assert.equal(
        logged[0].line,
        "[sidecar] INTERNAL_RUNTIME_DIAGNOSTIC: type=error, message=Upstream error with [REDACTED] and [REDACTED]",
      );
      assert.equal(
        logged[1].line,
        "[sidecar] INTERNAL_RUNTIME_DIAGNOSTIC: type=warning, message=[oversized diagnostic omitted]",
      );
      for (const entry of logged) {
        assert.ok(!entry.line.includes(secret), "raw secret must not appear in logs");
        assert.ok(!entry.line.includes(encoded), "encoded secret must not appear in logs");
      }
    } finally {
      stub.restore();
    }
  });
});

describe("collectServiceDiagnostics", () => {
  it("redacts inline credentials while preserving schema field paths", () => {
    const raw = [
      'Failed parsing {"apiKey": "literal-secret-1489"}', // pragma: allowlist secret — synthetic test credential
      "endpoint https://alice:s3cr3t@example.com/v1", // pragma: allowlist secret — synthetic test credential
      "Authorization: Bearer tok-1489-secret", // pragma: allowlist secret — synthetic test credential
      "x-api-key: raw-header-secret-1489", // pragma: allowlist secret — synthetic test credential
      "providers.acme.apiKey: must be string",
      "providers.acme.headers.Authorization: must be string",
    ].join("\n");

    const scrubbed = redactDiagnosticSecrets(raw);
    assert.ok(!scrubbed.includes("literal-secret-1489"), "JSON apiKey literal must be redacted");
    assert.ok(!scrubbed.includes("alice:s3cr3t"), "URL userinfo must be redacted");
    assert.ok(!scrubbed.includes("tok-1489-secret"), "Bearer token must be redacted");
    assert.ok(!scrubbed.includes("raw-header-secret-1489"), "x-api-key header must be redacted");
    assert.ok(
      scrubbed.includes("providers.acme.apiKey: must be string"),
      "dotted apiKey schema path must be preserved",
    );
    assert.ok(
      scrubbed.includes("providers.acme.headers.Authorization: must be string"),
      "dotted headers.Authorization schema path must be preserved",
    );
  });
});
