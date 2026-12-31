/** #1540 — AFK details that /api/status hides from LAN callers. */
import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { writeGlobalAfkPresence } from "../../../extensions/shared/afk-presence.ts";
import { createPidashApiRouter } from "../../../scripts/pidash-api.ts";
import {
  type PiClient,
} from "../../../scripts/pidash-session-state.ts";
import { makeTempDir } from "../helpers/temp-dirs.js";

const ambientAfkFile = process.env.PI_AFK_FILE;
let isolatedAfkFile = "";

beforeEach(() => {
  isolatedAfkFile = path.join(makeTempDir("pidash-afk-file-"), "afk.json");
  process.env.PI_AFK_FILE = isolatedAfkFile;
});

afterEach(async () => {
  if (ambientAfkFile === undefined) delete process.env.PI_AFK_FILE;
  else process.env.PI_AFK_FILE = ambientAfkFile;
});

function invokeApi(
  router: ReturnType<typeof createPidashApiRouter>,
  urlPath: string,
  opts?: { remoteAddress?: string; host?: string },
): Promise<{ statusCode: number; body: any }> {
  return new Promise((resolve) => {
    let statusCode = 0;
    let raw = "";
    let ended = false;
    const req = {
      method: "GET",
      url: urlPath,
      headers: { host: opts?.host ?? "127.0.0.1:19190" },
      socket: { remoteAddress: opts?.remoteAddress ?? "127.0.0.1" },
    } as unknown as IncomingMessage;
    const res = {
      get writableEnded() { return ended; },
      setHeader() {},
      writeHead(code: number) { statusCode = code; },
      end(chunk?: string | Buffer) {
        if (chunk !== undefined) raw += String(chunk);
        ended = true;
        resolve({ statusCode, body: JSON.parse(raw) });
      },
    } as unknown as ServerResponse;
    router(new URL(urlPath, "http://127.0.0.1:19190"), req, res);
  });
}

describe("PiDash loopback /api/* AFK exposure", () => {
  it("redacts sourceSessionKey and sourcePid from /api/status globalAfk for non-loopback LAN callers", async () => {
    const cwd = makeTempDir("pidash-api-afk-lan-");
    const piClients = new Map<string, PiClient>();
    writeGlobalAfkPresence(
      {
        version: 1,
        away: true,
        reason: "manual",
        activatedAt: 1700000000000,
        sourceSessionKey: "secret-session-key",
        sourcePid: 4242,
      },
      isolatedAfkFile,
    );

    const router = createPidashApiRouter({
      getPort: () => 19190,
      getBind: () => "0.0.0.0",
      getPiClients: () => piClients,
      getBrowserCount: () => 0,
      getAsyncAgents: () => [],
      defaultCwd: cwd,
      env: { ...process.env, PI_AFK_FILE: isolatedAfkFile },
      probeLocalHttp: async () => null,
      execVersionCmd: async () => null,
    });

    const { statusCode, body } = await invokeApi(router, `/api/status?cwd=${encodeURIComponent(cwd)}`, {
      remoteAddress: "192.168.1.50",
      host: "192.168.1.10:19190",
    });
    assert.equal(statusCode, 200);
    assert.equal(body.globalAfk.away, true);
    assert.equal(body.globalAfk.reason, "manual");
    assert.equal(body.globalAfk.sourceSessionKey, "secret-session-key");
    assert.equal(body.globalAfk.sourcePid, 4242);
  });
});
