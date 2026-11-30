/**
 * Cohesive SVG favicons, /favicon.ico HTTP handling, and Status Page live green-dot badge (#1621).
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import { describe, it } from "node:test";
import { createDaemonServer } from "../../../scripts/daemon-shared.ts";
import { makeTempDir } from "../helpers/temp-dirs.js";

const _require = createRequire(import.meta.url);
const { JSDOM } = _require("jsdom") as {
  JSDOM: new (
    html: string,
    options?: {
      url?: string;
      runScripts?: string;
      beforeParse?: (window: Record<string, unknown>) => void;
    },
  ) => {
    window: {
      document: { getElementById: (id: string) => { getAttribute: (name: string) => string | null } | null };
      close: () => void;
    };
  };
};

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const PIDASH_INDEX = path.join(REPO_ROOT, "extensions/pidash/pidash-ui/index.html");
const PIDASH_SVG = path.join(REPO_ROOT, "extensions/pidash/pidash-ui/public/favicon.svg");
const PIDASH_DIST = path.join(REPO_ROOT, "extensions/pidash/pidash-ui/dist");
const PIDIFF_INDEX = path.join(REPO_ROOT, "extensions/pidiff/pidiff-ui/index.html");
const PIDIFF_SVG = path.join(REPO_ROOT, "extensions/pidiff/pidiff-ui/public/favicon.svg");
const PIDIFF_DIST = path.join(REPO_ROOT, "extensions/pidiff/pidiff-ui/dist");
const STATUSPAGE_HTML = path.join(REPO_ROOT, "scripts/statuspage/statuspage.html");
const PACKAGE_JSON = path.join(REPO_ROOT, "package.json");

function decodeFaviconDataUri(href: string): string {
  assert.ok(href.startsWith("data:image/svg+xml,"), `Expected SVG data URI, got: ${href}`);
  return decodeURIComponent(href.slice("data:image/svg+xml,".length));
}

async function withDaemonServer<T>(
  uiDir: string,
  uiName: string,
  fn: (baseUrl: string) => Promise<T>,
): Promise<T> {
  const daemon = createDaemonServer({
    port: 0,
    uiDir,
    uiName,
    log: () => {},
    onPiMessage: () => {},
    onPiClose: () => {},
  });
  await new Promise<void>((resolve) => {
    daemon.server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = daemon.server.address() as AddressInfo;
  try {
    return await fn(`http://127.0.0.1:${addr.port}`);
  } finally {
    await new Promise<void>((resolve) => daemon.server.close(() => resolve()));
  }
}

describe("HTML favicon links and SVG assets (#1621)", () => {
  it("PiDash index.html links /favicon.svg with image/svg+xml", () => {
    const html = readFileSync(PIDASH_INDEX, "utf8");
    assert.match(html, /<link\b[^>]*rel="icon"[^>]*type="image\/svg\+xml"[^>]*href="\/favicon\.svg"/);
  });

  it("PiDiff index.html links /favicon.svg with image/svg+xml", () => {
    const html = readFileSync(PIDIFF_INDEX, "utf8");
    assert.match(html, /<link\b[^>]*rel="icon"[^>]*type="image\/svg\+xml"[^>]*href="\/favicon\.svg"/);
  });

  it("Status Page template embeds id=statuspage-favicon with image/svg+xml", () => {
    const html = readFileSync(STATUSPAGE_HTML, "utf8");
    assert.match(
      html,
      /<link\b[^>]*id="statuspage-favicon"[^>]*rel="icon"[^>]*type="image\/svg\+xml"[^>]*href="__FAVICON__"/,
    );
  });

  it("PiDash favicon.svg uses the shared dark palette and blue pi emblem", () => {
    const svg = readFileSync(PIDASH_SVG, "utf8");
    assert.ok(svg.includes('viewBox="0 0 32 32"'));
    assert.ok(svg.includes("#0d1117"));
    assert.ok(svg.includes("#30363d"));
    assert.ok(svg.includes("#388bfd"));
  });

  it("PiDiff favicon.svg uses the shared dark palette and green/red split-diff emblem", () => {
    const svg = readFileSync(PIDIFF_SVG, "utf8");
    assert.ok(svg.includes('viewBox="0 0 32 32"'));
    assert.ok(svg.includes("#0d1117"));
    assert.ok(svg.includes("#30363d"));
    assert.ok(svg.includes("#3fb950"));
    assert.ok(svg.includes("#f85149"));
  });

  it("package.json files list ships public/ assets for both pidash-ui and pidiff-ui", () => {
    const pkg = JSON.parse(readFileSync(PACKAGE_JSON, "utf8")) as { files?: string[] };
    assert.ok(pkg.files?.includes("extensions/pidash/pidash-ui/public/"));
    assert.ok(pkg.files?.includes("extensions/pidiff/pidiff-ui/public/"));
  });
});

describe("daemon HTTP /favicon.ico handling for pidash-server and pidiff-server (#1621)", () => {
  it("pidash daemon serves 200 image/svg+xml for GET /favicon.ico (never 404 or HTML)", async () => {
    const expectedSvg = readFileSync(PIDASH_SVG, "utf8");
    await withDaemonServer(PIDASH_DIST, "pidash-ui", async (baseUrl) => {
      const res = await fetch(`${baseUrl}/favicon.ico`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-type"), "image/svg+xml");
      assert.equal(await res.text(), expectedSvg);
    });
  });

  it("pidiff daemon serves 200 image/svg+xml for GET /favicon.ico (never 404 or HTML)", async () => {
    const expectedSvg = readFileSync(PIDIFF_SVG, "utf8");
    await withDaemonServer(PIDIFF_DIST, "pidiff-ui", async (baseUrl) => {
      const res = await fetch(`${baseUrl}/favicon.ico`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-type"), "image/svg+xml");
      assert.equal(await res.text(), expectedSvg);
    });
  });

  it("falls back to ../public/favicon.svg when dist/ has not been built yet", async () => {
    const root = makeTempDir("favicon-pub-fallback-");
    try {
      const publicDir = path.join(root, "public");
      const distDir = path.join(root, "dist");
      mkdirSync(publicDir, { recursive: true });
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"></svg>';
      writeFileSync(path.join(publicDir, "favicon.svg"), svg);

      await withDaemonServer(distDir, "test-ui", async (baseUrl) => {
        const res = await fetch(`${baseUrl}/favicon.ico`);
        assert.equal(res.status, 200);
        assert.equal(res.headers.get("content-type"), "image/svg+xml");
        assert.equal(await res.text(), svg);
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("returns 204 (never 404 or SPA HTML fallback) when no favicon file exists", async () => {
    const dir = makeTempDir("favicon-empty-dist-");
    try {
      writeFileSync(path.join(dir, "index.html"), "<html><body>SPA</body></html>");
      await withDaemonServer(dir, "test-ui", async (baseUrl) => {
        const res = await fetch(`${baseUrl}/favicon.ico`);
        assert.equal(res.status, 204);
        assert.equal(await res.text(), "");
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prefers favicon.ico with image/x-icon when present in dist/", async () => {
    const dir = makeTempDir("favicon-ico-present-");
    try {
      writeFileSync(path.join(dir, "favicon.ico"), Buffer.from([0, 0, 1, 0]));
      await withDaemonServer(dir, "test-ui", async (baseUrl) => {
        const res = await fetch(`${baseUrl}/favicon.ico`);
        assert.equal(res.status, 200);
        assert.equal(res.headers.get("content-type"), "image/x-icon");
        assert.equal((await res.arrayBuffer()).byteLength, 4);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Status Page dynamic green-dot favicon badge (#1621)", () => {
  interface MockRepoEntry {
    slug: string;
    label: string;
    summary: { open: number; ready_for_user: number };
  }

  function buildPayload(repo: string, readyCount: number, generatedAt: string) {
    return {
      generated_at: generatedAt,
      repo,
      prs: Array.from({ length: readyCount }, (_, i) => ({
        number: i + 1,
        title: `Ready PR #${i + 1}`,
        url: `https://github.com/${repo}/pull/${i + 1}`,
        branch: `feat/pr-${i + 1}`,
        head_short: "abcdef12",
        ready_for_user: true,
        qodo_approved: true,
        watched: [],
        watched_failed: [],
        human_gated: [],
        other: [],
        worktree: { available: false, state: "none" },
      })),
      no_pr: [],
      scratch: [],
      merged: [],
      coms_peers: [],
      open_issues: [],
      stage: null,
      attention: [],
      summary: { open: readyCount, qodo_approved: readyCount, failing_check: 0, ready_for_user: readyCount },
    };
  }

  async function mountStatusPage(opts: {
    initialPayload: ReturnType<typeof buildPayload>;
    reposPayload?: { multi: boolean; hub: boolean; repos: MockRepoEntry[] };
    statusByUrl?: Record<string, ReturnType<typeof buildPayload>>;
  }) {
    const template = readFileSync(STATUSPAGE_HTML, "utf8");
    const html = template
      .replace("__TITLE__", "Test — PR status")
      .replace("__FAVICON__", "")
      .replace("__SHARED_THEME_CSS__", "")
      .replace("__HEADING__", "Test PR status")
      .replace("__META__", "")
      .replace("__PODMAN_BUILD__", "")
      .replace("__STAGE__", "")
      .replace("__ATTENTION__", "")
      .replace("__CARDS__", "")
      .replace("__NO_PR__", "")
      .replace("__RUNNING_AGENTS__", "")
      .replace("__COMS_PEERS__", "")
      .replace("__OPEN_ISSUES__", "")
      .replace("__MERGED__", "")
      .replace("__DATA__", JSON.stringify(opts.initialPayload).replace(/<\//g, "<\\/"));

    const eventListeners = new Map<string, Array<(ev: { data?: string }) => void>>();
    let currentReposPayload = opts.reposPayload ?? { multi: false, hub: false, repos: [] };
    const statusMap = opts.statusByUrl ?? {};

    const dom = new JSDOM(html, {
      url: "http://127.0.0.1:47145/",
      runScripts: "dangerously",
      beforeParse(window: Record<string, unknown>) {
        window.EventSource = class MockEventSource {
          readyState = 1;
          onopen: (() => void) | null = null;
          onerror: (() => void) | null = null;
          addEventListener(type: string, cb: (ev: { data?: string }) => void) {
            const list = eventListeners.get(type) ?? [];
            list.push(cb);
            eventListeners.set(type, list);
          }
          close() {
            this.readyState = 2;
          }
        };
        (window.EventSource as { CLOSED?: number }).CLOSED = 2;
        window.setInterval = () => 0;
        window.fetch = async (rawUrl: string) => {
          const clean = String(rawUrl).split("?")[0];
          if (clean === "/repos.json") {
            return { ok: true, status: 200, json: async () => currentReposPayload };
          }
          if (statusMap[clean]) {
            return { ok: true, status: 200, json: async () => statusMap[clean] };
          }
          return { ok: false, status: 404, json: async () => ({}) };
        };
      },
    });

    const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 25));
    await flush();

    return {
      dom,
      getFaviconSvg: () => {
        const link = dom.window.document.getElementById("statuspage-favicon");
        assert.ok(link, "Expected #statuspage-favicon link element");
        return decodeFaviconDataUri(link.getAttribute("href") || "");
      },
      setReposPayload: (next: { multi: boolean; hub: boolean; repos: MockRepoEntry[] }) => {
        currentReposPayload = next;
      },
      setStatusFor: (urlPath: string, payload: ReturnType<typeof buildPayload>) => {
        statusMap[urlPath] = payload;
      },
      emitSse: async (type: string, data: unknown) => {
        for (const cb of eventListeners.get(type) ?? []) {
          cb({ data: JSON.stringify(data) });
        }
        await flush();
      },
      close: () => dom.window.close(),
    };
  }

  it("toggles green dot dynamically in single-repo mode on SSE status updates", async () => {
    const page = await mountStatusPage({
      initialPayload: buildPayload("acme/single", 0, "2026-01-01T00:00:00Z"),
    });
    try {
      assert.equal(page.getFaviconSvg().includes("#3fb950"), false);

      page.setStatusFor("./status.json", buildPayload("acme/single", 1, "2026-01-01T00:01:00Z"));
      await page.emitSse("update", { generated_at: "2026-01-01T00:01:00Z" });
      assert.equal(page.getFaviconSvg().includes("#3fb950"), true);

      page.setStatusFor("./status.json", buildPayload("acme/single", 0, "2026-01-01T00:02:00Z"));
      await page.emitSse("update", { generated_at: "2026-01-01T00:02:00Z" });
      assert.equal(page.getFaviconSvg().includes("#3fb950"), false);
    } finally {
      page.close();
    }
  });

  it("shows green dot in hub mode when ANY inactive repo has ready_for_user >= 1 and clears when all reach 0", async () => {
    const alpha0 = buildPayload("acme/alpha", 0, "2026-01-01T00:00:00Z");
    const page = await mountStatusPage({
      initialPayload: alpha0,
      reposPayload: {
        multi: true,
        hub: true,
        repos: [
          { slug: "alpha", label: "alpha", summary: { open: 1, ready_for_user: 0 } },
          { slug: "beta", label: "beta", summary: { open: 1, ready_for_user: 1 } },
        ],
      },
      statusByUrl: { "/r/alpha/status.json": alpha0 },
    });
    try {
      // Active repo alpha has 0 ready, but hub peer beta has 1 ready -> green dot ON
      assert.equal(page.getFaviconSvg().includes("#3fb950"), true);

      // Beta drops to 0 via SSE update -> green dot OFF without page reload
      page.setReposPayload({
        multi: true,
        hub: true,
        repos: [
          { slug: "alpha", label: "alpha", summary: { open: 1, ready_for_user: 0 } },
          { slug: "beta", label: "beta", summary: { open: 0, ready_for_user: 0 } },
        ],
      });
      await page.emitSse("update", { slug: "beta", generated_at: "2026-01-01T00:01:00Z" });
      assert.equal(page.getFaviconSvg().includes("#3fb950"), false);

      // Active repo alpha transitions 0 -> 1 via status.json before /repos.json catches up -> green dot ON
      page.setStatusFor("/r/alpha/status.json", buildPayload("acme/alpha", 1, "2026-01-01T00:02:00Z"));
      await page.emitSse("update", { slug: "alpha", generated_at: "2026-01-01T00:02:00Z" });
      assert.equal(page.getFaviconSvg().includes("#3fb950"), true);

      // Active repo alpha drops back to 0 while /repos.json still lags -> green dot OFF
      page.setStatusFor("/r/alpha/status.json", buildPayload("acme/alpha", 0, "2026-01-01T00:03:00Z"));
      await page.emitSse("update", { slug: "alpha", generated_at: "2026-01-01T00:03:00Z" });
      assert.equal(page.getFaviconSvg().includes("#3fb950"), false);
    } finally {
      page.close();
    }
  });
});
