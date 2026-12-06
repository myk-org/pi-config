/**
 * JSDOM UI tests for the Status Page header actions row (#1681): `#meta` and the
 * refresh / pi-dash actions must stack vertically instead of sharing one inline row.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { describe, it } from "node:test";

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
    window: any;
  };
};

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const STATUSPAGE_HTML = path.join(REPO_ROOT, "scripts/statuspage/statuspage.html");

const PIDASH_URL = "http://127.0.0.1:19190";

const INITIAL_DATA = {
  repo: "myk-org/pi-config",
  prs: [],
  summary: {},
  daemons: {
    pidash: { running: true, url: PIDASH_URL, port: 19190, bind: "127.0.0.1" },
  },
};

function buildUsagePayload() {
  const zero = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    reasoning_tokens: 0,
    total_tokens: 0,
    cache_hit_pct: 0,
  };
  return {
    period: "today",
    date_range: { from: null, to: null },
    active_days: [],
    generated_at: "2026-12-03T12:00:00Z",
    db_stats: { files_indexed: 1, files_updated: 0, sync_ms: 1.2 },
    totals: { cost_usd: 0, ...zero, turns: 0, sessions: 0, projects: 0 },
    models: [],
    kinds: [],
    projects: [],
  };
}

function renderTemplate(): string {
  const replacements: Record<string, string> = {
    __TITLE__: "myk-org/pi-config — PR status",
    __HEADING__: "myk-org/pi-config PR status",
    __SHARED_THEME_CSS__: "",
    __FAVICON__: "",
    __META__: "",
    __PODMAN_BUILD__: "",
    __STAGE__: "",
    __ATTENTION__: "",
    __CARDS__: "",
    __NO_PR__: "",
    __RUNNING_AGENTS__: "",
    __COMS_PEERS__: "",
    __OPEN_ISSUES__: "",
    __MERGED__: "",
    __DATA__: JSON.stringify(INITIAL_DATA).replace(/<\//g, "<\\/"),
  };
  let html = readFileSync(STATUSPAGE_HTML, "utf8");
  for (const [placeholder, value] of Object.entries(replacements)) {
    html = html.split(placeholder).join(value);
  }
  assert.equal(/__[A-Z]+__/.test(html), false, "Status Page template placeholders must all be substituted");
  return html;
}

async function mountStatuspageDom(opts?: { url?: string }) {
  const html = renderTemplate();
  const usagePayload = buildUsagePayload();
  const requests: Array<{ url: string; method: string }> = [];

  const dom = new JSDOM(html, {
    url: opts?.url ?? "http://127.0.0.1:47145/",
    runScripts: "dangerously",
    beforeParse(window: Record<string, unknown>) {
      window.EventSource = class MockEventSource {
        readyState = 1;
        addEventListener() {}
        close() {}
      };
      (window.EventSource as any).CLOSED = 2;
      window.setInterval = () => 0;
      window.fetch = async (rawUrl: string, init?: { method?: string }) => {
        const urlStr = String(rawUrl);
        requests.push({ url: urlStr, method: String((init && init.method) || "GET").toUpperCase() });
        const clean = urlStr.split("?")[0];
        if (clean === "/api/usage") {
          return { ok: true, status: 200, json: async () => usagePayload };
        }
        if (clean === "/repos.json") {
          return { ok: true, status: 200, json: async () => ({ multi: false, hub: false, repos: [] }) };
        }
        if (clean === "./refresh" || clean === "/refresh") {
          return { ok: true, status: 200, json: async () => ({ ok: true, ...INITIAL_DATA }) };
        }
        return { ok: false, status: 404, json: async () => ({}) };
      };
    },
  });

  await new Promise((r) => setTimeout(r, 40));
  return { dom, requests };
}

function childIds(el: any): string[] {
  return Array.from(el.children as Iterable<any>).map((child: any) => String(child.id));
}

describe("Status Page header actions row (#1681)", () => {
  it("stacks #meta above #status-meta-actions inside #status-meta-row", async () => {
    const { dom } = await mountStatuspageDom();
    try {
      const doc = dom.window.document;
      const metaRow = doc.getElementById("status-meta-row");
      assert.ok(metaRow, "Expected #status-meta-row");
      assert.equal(metaRow.classList.contains("meta-row"), true, "#status-meta-row must keep the meta-row class");

      const metaRowStyle = dom.window.getComputedStyle(metaRow);
      assert.equal(metaRowStyle.display, "flex");
      assert.equal(metaRowStyle.flexDirection, "column");
      assert.equal(metaRowStyle.alignItems, "flex-start");
      assert.equal(metaRowStyle.gap || metaRow.style.gap, "8px");

      assert.deepEqual(childIds(metaRow), ["meta", "status-meta-actions"]);

      const actions = doc.getElementById("status-meta-actions");
      assert.ok(actions, "Expected #status-meta-actions");
      assert.equal(actions.classList.contains("meta-actions"), true, "#status-meta-actions must use the meta-actions class");
      const actionsStyle = dom.window.getComputedStyle(actions);
      assert.equal(actionsStyle.display, "flex");
      assert.equal(actionsStyle.alignItems, "center");
      assert.equal(actionsStyle.flexWrap, "wrap");
      assert.equal(actions.style.gap, "8px");
      assert.deepEqual(childIds(actions), ["refresh", "pidash-link"]);

      const refresh = doc.getElementById("refresh");
      assert.ok(refresh, "Expected #refresh button");
      assert.equal(refresh.style.marginLeft, "", "#refresh must not carry the old inline margin-left");
      assert.notEqual(dom.window.getComputedStyle(refresh).marginLeft, "2px");
    } finally {
      dom.window.close();
    }
  });

  it("posts to /refresh when clicking #refresh", async () => {
    const { dom, requests } = await mountStatuspageDom();
    try {
      const refresh = dom.window.document.getElementById("refresh");
      assert.ok(refresh, "Expected #refresh button");

      refresh.click();
      await new Promise((r) => setTimeout(r, 30));
      assert.ok(
        requests.some((r) => r.method === "POST" && r.url.split("?")[0].endsWith("/refresh")),
        "Clicking #refresh must POST to the refresh endpoint",
      );
    } finally {
      dom.window.close();
    }
  });

  it("shows #pidash-link inside #status-meta-actions when PiDash is running", async () => {
    const { dom } = await mountStatuspageDom();
    try {
      const doc = dom.window.document;
      const actions = doc.getElementById("status-meta-actions");
      assert.ok(actions, "Expected #status-meta-actions");

      const pidashLink = doc.getElementById("pidash-link");
      assert.ok(pidashLink, "Expected #pidash-link");
      assert.equal(actions.contains(pidashLink), true, "#pidash-link must live inside #status-meta-actions");
      assert.equal(pidashLink.style.display, "inline-block");
      assert.equal(dom.window.getComputedStyle(pidashLink).display, "inline-block");
      assert.match(pidashLink.href, /^http:\/\/127\.0\.0\.1:19190\/?$/);
    } finally {
      dom.window.close();
    }
  });

  it("hides #status-meta-row in Usage view", async () => {
    const { dom } = await mountStatuspageDom();
    try {
      const doc = dom.window.document;
      const metaRow = doc.getElementById("status-meta-row");
      assert.ok(metaRow, "Expected #status-meta-row");

      const usageTab = doc.getElementById("sidebar-usage-tab");
      assert.ok(usageTab, "Expected #sidebar-usage-tab");
      usageTab.click();
      await new Promise((r) => setTimeout(r, 40));

      assert.equal(metaRow.style.display, "none", "Usage view must hide the whole row, not just #meta");
      assert.equal(dom.window.getComputedStyle(metaRow).display, "none");
    } finally {
      dom.window.close();
    }
  });

  it("restores stacked #status-meta-row layout when returning from Usage view", async () => {
    const { dom } = await mountStatuspageDom();
    try {
      const doc = dom.window.document;
      const metaRow = doc.getElementById("status-meta-row");
      assert.ok(metaRow, "Expected #status-meta-row");

      const usageTab = doc.getElementById("sidebar-usage-tab");
      assert.ok(usageTab, "Expected #sidebar-usage-tab");
      usageTab.click();
      await new Promise((r) => setTimeout(r, 40));

      assert.equal(metaRow.style.display, "none", "Usage view must hide the whole row, not just #meta");
      assert.equal(dom.window.getComputedStyle(metaRow).display, "none");

      dom.window.history.pushState({}, "", "/");
      dom.window.dispatchEvent(new dom.window.PopStateEvent("popstate"));
      await new Promise((r) => setTimeout(r, 40));

      const restored = dom.window.getComputedStyle(metaRow);
      assert.equal(restored.display, "flex");
      assert.equal(restored.flexDirection, "column");
      assert.equal(restored.alignItems, "flex-start");
    } finally {
      dom.window.close();
    }
  });
});
