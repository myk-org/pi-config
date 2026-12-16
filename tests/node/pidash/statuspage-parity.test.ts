import assert from "node:assert/strict";
import * as fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { createPidashApiRouter, type PidashApiDeps } from "../../../scripts/pidash-api.ts";
import {
  buildStatuspageUrl,
  buildStatuspageUsageUrl,
  deriveStatuspageRepoSlug,
} from "../../../extensions/pidash/pidash-ui/src/lib/pidash-ux-helpers.ts";
import {
  clearSettingsCache,
  setGlobalSettingsPath,
} from "../../../extensions/orchestrator/project-settings.ts";

function invokeGet(
  router: ReturnType<typeof createPidashApiRouter>,
  urlPath: string,
): Promise<{ statusCode: number; json: any }> {
  return new Promise((resolve) => {
    let statusCode = 0;
    let body = "";
    let ended = false;
    const req = {
      method: "GET",
      url: urlPath,
      headers: { host: "127.0.0.1:19190" },
      socket: { remoteAddress: "127.0.0.1" },
    } as unknown as IncomingMessage;
    const res = {
      get writableEnded() {
        return ended;
      },
      setHeader() {},
      writeHead(code: number) {
        statusCode = code;
      },
      end(chunk?: string | Buffer) {
        if (chunk !== undefined) body += String(chunk);
        ended = true;
        resolve({ statusCode, json: body ? JSON.parse(body) : null });
      },
    } as unknown as ServerResponse;
    const url = new URL(urlPath, "http://127.0.0.1:19190");
    const handled = router(url, req, res);
    if (!handled) resolve({ statusCode: 0, json: null });
  });
}

describe("pidash statuspage parity", () => {
  let tmpDir: string;
  let homeDir: string;
  let repoDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pidash-sp-parity-"));
    homeDir = path.join(tmpDir, "home");
    repoDir = path.join(tmpDir, "sample-repo");
    fs.mkdirSync(path.join(homeDir, ".pi"), { recursive: true });
    fs.mkdirSync(repoDir, { recursive: true });
    setGlobalSettingsPath(path.join(homeDir, ".pi", "pi-config-settings.json"));
    clearSettingsCache();
  });

  afterEach(() => {
    setGlobalSettingsPath(null);
    clearSettingsCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeDeps(probe: PidashApiDeps["probeLocalHttp"]): PidashApiDeps {
    return {
      getPort: () => 19190,
      getPiClients: () => new Map(),
      getBrowserCount: () => 0,
      getAsyncAgents: () => [],
      defaultCwd: repoDir,
      homeDir,
      comsDir: path.join(homeDir, ".pi", "coms"),
      probeLocalHttp: probe,
      execVersionCmd: async () => "1.0.0",
    };
  }

  it("exposes running statuspage daemon state on /api/daemons", async () => {
    fs.writeFileSync(
      path.join(homeDir, ".pi", "statuspage-server.lock"),
      JSON.stringify({ pid: 4321, port: 47210, hub: true }),
      "utf8",
    );
    const router = createPidashApiRouter(
      makeDeps(async (port, urlPath) => {
        if (port === 47210 && urlPath === "/api/health") {
          return {
            ok: true,
            status: 200,
            body: { status: "ok", service: "statuspage", port: 47210, pid: 4321, hub: true, repos: 3 },
          };
        }
        return null;
      }),
    );

    const res = await invokeGet(router, `/api/daemons?cwd=${encodeURIComponent(repoDir)}`);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json.statuspage, {
      running: true,
      healthy: true,
      status: "ok",
      port: 47210,
      bind: "127.0.0.1",
      pid: 4321,
      url: "http://127.0.0.1:47210",
      hub: true,
      repos: 3,
      autoRefresh: null,
    });
  });

  it("reports statuspage stopped when health response does not identify statuspage", async () => {
    fs.writeFileSync(
      path.join(homeDir, ".pi", "statuspage-server.lock"),
      JSON.stringify({ pid: 4321, port: 47211, hub: true }),
      "utf8",
    );
    const router = createPidashApiRouter(
      makeDeps(async (port, urlPath) => {
        if (port === 47211 && urlPath === "/api/health") {
          return { ok: true, status: 200, body: { status: "ok", service: "unrelated" } };
        }
        return null;
      }),
    );

    const res = await invokeGet(router, `/api/daemons?cwd=${encodeURIComponent(repoDir)}`);
    assert.equal(res.statusCode, 200);
    assert.equal(res.json.statuspage.running, false);
    assert.equal(res.json.statuspage.url, null);
  });

  it("exposes daemons.statuspage on /api/status", async () => {
    fs.writeFileSync(
      path.join(homeDir, ".pi", "statuspage-server.lock"),
      JSON.stringify({ pid: 5555, port: 47300, hub: true }),
      "utf8",
    );
    const router = createPidashApiRouter(
      makeDeps(async (port, urlPath) => {
        if (port === 47300 && urlPath === "/api/health") {
          return {
            ok: true,
            status: 200,
            body: { status: "ok", service: "statuspage", port: 47300, pid: 5555, hub: true, repos: 2 },
          };
        }
        return null;
      }),
    );

    const res = await invokeGet(router, `/api/status?cwd=${encodeURIComponent(repoDir)}`);
    assert.equal(res.statusCode, 200);
    assert.equal(res.json.daemons.statuspage.running, true);
    assert.equal(res.json.daemons.statuspage.url, "http://127.0.0.1:47300");
  });

  it("derives repo slug normalizing linked worktree paths", () => {
    assert.equal(
      deriveStatuspageRepoSlug({ cwd: "/workspace/my-project/.worktrees/feat-123", statuspageSlug: null }),
      "my-project",
    );
    assert.equal(
      deriveStatuspageRepoSlug({ cwd: "/workspace/other", statuspageSlug: "explicit-slug" }),
      "explicit-slug",
    );
  });

  it("builds Status Page deep-link URL using session port or fallback port", () => {
    assert.equal(
      buildStatuspageUrl({ statuspagePort: 47145, statuspageSlug: "demo", cwd: "/tmp/demo" }),
      "http://127.0.0.1:47145/?repo=demo",
    );
    assert.equal(
      buildStatuspageUrl({ statuspagePort: null, statuspageSlug: null, cwd: "/tmp/demo-app" }, 47200),
      "http://127.0.0.1:47200/?repo=demo-app",
    );
    assert.equal(buildStatuspageUrl({ statuspagePort: null, statuspageSlug: null, cwd: "/tmp/demo" }, null), null);
  });

  it("rewrites loopback Status Page URL to non-loopback LAN and IPv6 browser hosts", () => {
    assert.equal(
      buildStatuspageUrl({ statuspagePort: 47145, statuspageSlug: "demo", cwd: "/tmp/demo" }, null, "192.168.1.50"),
      "http://192.168.1.50:47145/?repo=demo",
    );
    assert.equal(
      buildStatuspageUrl({ statuspagePort: 47145, statuspageSlug: "demo", cwd: "/tmp/demo" }, null, "2001:db8::1"),
      "http://[2001:db8::1]:47145/?repo=demo",
    );
    assert.equal(
      buildStatuspageUrl({ statuspagePort: 47145, statuspageSlug: "demo", cwd: "/tmp/demo" }, null, "[2001:db8::1]"),
      "http://[2001:db8::1]:47145/?repo=demo",
    );
    assert.equal(
      buildStatuspageUrl({ statuspagePort: 47145, statuspageSlug: "demo", cwd: "/tmp/demo" }, null, "::1"),
      "http://[::1]:47145/?repo=demo",
    );
    assert.equal(
      buildStatuspageUrl({ statuspagePort: 47145, statuspageSlug: "demo", cwd: "/tmp/demo" }, null, "localhost"),
      "http://127.0.0.1:47145/?repo=demo",
    );
    // Bind-aware resolution: loopback targets (including expanded IPv6 & IPv4-mapped) hidden on LAN browser
    assert.equal(
      buildStatuspageUrl({ statuspagePort: 47145, statuspageSlug: "demo", cwd: "/tmp/demo" }, null, "192.168.1.50", "127.0.0.1"),
      null,
    );
    assert.equal(
      buildStatuspageUrl(
        { statuspagePort: 47145, statuspageSlug: "demo", cwd: "/tmp/demo" },
        null,
        "192.168.1.50",
        "0:0:0:0:0:0:0:1",
      ),
      null,
    );
    assert.equal(
      buildStatuspageUrl(
        { statuspagePort: 47145, statuspageSlug: "demo", cwd: "/tmp/demo" },
        null,
        "192.168.1.50",
        "::ffff:127.0.0.1",
      ),
      null,
    );
    assert.equal(
      buildStatuspageUrl({ statuspagePort: 47145, statuspageSlug: "demo", cwd: "/tmp/demo" }, null, "192.168.1.50", "100.64.9.9"),
      "http://100.64.9.9:47145/?repo=demo",
    );
    assert.equal(
      buildStatuspageUrl({ statuspagePort: 47145, statuspageSlug: "demo", cwd: "/tmp/demo" }, null, "192.168.1.50", "0.0.0.0"),
      "http://192.168.1.50:47145/?repo=demo",
    );
  });

  it("uses lanHost for Status Page URL when statuspage_bind is 0.0.0.0 on localhost browser", () => {
    assert.equal(
      buildStatuspageUrl(
        { statuspagePort: 47145, statuspageSlug: "demo", cwd: "/tmp/demo" },
        null,
        "localhost",
        "0.0.0.0",
        "192.168.10.50",
      ),
      "http://192.168.10.50:47145/?repo=demo",
    );
  });

  it("preserves remote browserHostname for Status Page URL when statuspage_bind is 0.0.0.0", () => {
    assert.equal(
      buildStatuspageUrl(
        { statuspagePort: 47145, statuspageSlug: "demo", cwd: "/tmp/demo" },
        null,
        "100.64.2.3",
        "0.0.0.0",
        "192.168.10.50",
      ),
      "http://100.64.2.3:47145/?repo=demo",
    );
  });

  it("falls back to 127.0.0.1 for Status Page URL when statuspage_bind is 0.0.0.0 without lanHost", () => {
    assert.equal(
      buildStatuspageUrl(
        { statuspagePort: 47145, statuspageSlug: "demo", cwd: "/tmp/demo" },
        null,
        "localhost",
        "0.0.0.0",
        null,
      ),
      "http://127.0.0.1:47145/?repo=demo",
    );
  });

  it("uses lanHost for Status Page Usage URL when statuspage_bind is 0.0.0.0 on localhost browser", () => {
    assert.equal(
      buildStatuspageUsageUrl(47145, "localhost", { period: "7d" }, "0.0.0.0", "192.168.10.50"),
      "http://192.168.10.50:47145/?view=usage&period=7d",
    );
  });

  it("falls back to 127.0.0.1 for Status Page Usage URL when statuspage_bind is 0.0.0.0 without lanHost", () => {
    assert.equal(
      buildStatuspageUsageUrl(47145, "localhost", { period: "7d" }, "0.0.0.0", null),
      "http://127.0.0.1:47145/?view=usage&period=7d",
    );
  });
});
