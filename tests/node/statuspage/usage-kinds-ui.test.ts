/**
 * JSDOM UI tests for Status Page per-source (kind) usage breakdown and copy handler (#1641).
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

function buildUsagePayload() {
  const kinds = [
    {
      kind: "assistant",
      turns: 4,
      input_tokens: 1000,
      output_tokens: 200,
      cache_read_tokens: 500,
      cache_write_tokens: 0,
      reasoning_tokens: 0,
      total_tokens: 1700,
      cache_hit_pct: 33.3,
      cost_usd: 0.8,
      share_pct: 80.0,
    },
    {
      kind: "subagent",
      turns: 2,
      input_tokens: 300,
      output_tokens: 100,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      reasoning_tokens: 0,
      total_tokens: 400,
      cache_hit_pct: 0,
      cost_usd: 0.15,
      share_pct: 15.0,
    },
    {
      kind: "advisor",
      turns: 1,
      input_tokens: 100,
      output_tokens: 20,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      reasoning_tokens: 0,
      total_tokens: 120,
      cache_hit_pct: 0,
      cost_usd: 0.05,
      share_pct: 5.0,
    },
  ];
  const models = [
    {
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      turns: 6,
      input_tokens: 1300,
      output_tokens: 300,
      cache_read_tokens: 500,
      cache_write_tokens: 0,
      reasoning_tokens: 0,
      total_tokens: 2100,
      cache_hit_pct: 27.8,
      cost_usd: 0.95,
      share_pct: 95.0,
    },
    {
      provider: "google",
      model: "gemini-2.5-flash",
      turns: 1,
      input_tokens: 100,
      output_tokens: 20,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      reasoning_tokens: 0,
      total_tokens: 120,
      cache_hit_pct: 0,
      cost_usd: 0.05,
      share_pct: 5.0,
    },
  ];
  return {
    period: "all",
    date_range: { from: null, to: null },
    active_days: ["2026-05-10", "2026-05-15"],
    generated_at: "2026-12-03T12:00:00Z",
    db_stats: { files_indexed: 1, files_updated: 0, sync_ms: 1.2 },
    totals: {
      cost_usd: 1.0,
      input_tokens: 1400,
      output_tokens: 320,
      cache_read_tokens: 500,
      cache_write_tokens: 0,
      reasoning_tokens: 0,
      total_tokens: 2220,
      cache_hit_pct: 26.3,
      turns: 7,
      sessions: 1,
      projects: 1,
    },
    models,
    kinds,
    projects: [
      {
        project_key: "/workspace/demo",
        project_name: "demo",
        cost_usd: 1.0,
        total_tokens: 2220,
        input_tokens: 1400,
        output_tokens: 320,
        cache_read_tokens: 500,
        cache_write_tokens: 0,
        reasoning_tokens: 0,
        cache_hit_pct: 26.3,
        turns: 7,
        sessions_count: 1,
        last_ts: "2026-12-03T12:00:00Z",
        models,
        kinds,
        sessions: [
          {
            session_key: "sess-1#abcdef12",
            session_id: "sess-1",
            session_name: "Demo Session",
            session_cwd: "/workspace/demo",
            first_ts: "2026-12-03T11:00:00Z",
            last_ts: "2026-12-03T12:00:00Z",
            turns: 7,
            cost_usd: 1.0,
            total_tokens: 2220,
            input_tokens: 1400,
            output_tokens: 320,
            cache_read_tokens: 500,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
            cache_hit_pct: 26.3,
            models,
            kinds,
          },
        ],
      },
    ],
  };
}

async function mountStatuspageUsageDom(opts?: { url?: string }) {
  let html = readFileSync(STATUSPAGE_HTML, "utf8")
    .replace("__SHARED_THEME_CSS__", "")
    .replace("__FAVICON__", "")
    .replace("__REPO__", "myk-org/pi-config")
    .replace("__BRANCH__", "main")
    .replace("__GENERATED__", "2026-12-03T12:00:00Z")
    .replace("__SUMMARY__", "")
    .replace("__READY__", "")
    .replace("__NOT_READY__", "")
    .replace("__WORKTREES__", "")
    .replace("__COMS_PEERS__", "")
    .replace("__OPEN_ISSUES__", "")
    .replace("__MERGED__", "")
    .replace("__DATA__", JSON.stringify({ repo: "myk-org/pi-config", prs: [], summary: {} }).replace(/<\//g, "<\\/"));

  const copied: string[] = [];
  const fetchedUrls: string[] = [];
  const usagePayload = buildUsagePayload();

  const dom = new JSDOM(html, {
    url: opts?.url ?? "http://127.0.0.1:47145/?view=usage&period=all",
    runScripts: "dangerously",
    beforeParse(window: Record<string, unknown>) {
      window.EventSource = class MockEventSource {
        readyState = 1;
        addEventListener() {}
        close() {}
      };
      (window.EventSource as any).CLOSED = 2;
      window.setInterval = () => 0;
      (window.navigator as any).clipboard = {
        writeText: async (text: string) => {
          copied.push(text);
        },
      };
      window.fetch = async (rawUrl: string) => {
        const urlStr = String(rawUrl);
        fetchedUrls.push(urlStr);
        const clean = urlStr.split("?")[0];
        if (clean === "/api/usage") {
          const parsed = new URL(urlStr, "http://127.0.0.1:47145");
          const from = parsed.searchParams.get("from");
          const to = parsed.searchParams.get("to");
          const period = parsed.searchParams.get("period") || "all";
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ...usagePayload,
              period: from || to ? "custom" : period,
              date_range: { from: from || null, to: to || null },
            }),
          };
        }
        if (clean === "/repos.json") {
          return { ok: true, status: 200, json: async () => ({ multi: false, hub: false, repos: [] }) };
        }
        return { ok: false, status: 404, json: async () => ({}) };
      };
    },
  });

  await new Promise((r) => setTimeout(r, 40));
  return { dom, copied, fetchedUrls };
}

describe("Status Page Usage By Source panel (#1641)", () => {
  it("renders collapsed-by-default By Source table, copies breakdown, and omits unfiltered totals during model search", async () => {
    const { dom, copied } = await mountStatuspageUsageDom();
    try {
      const details = dom.window.document.querySelector('details[data-usage-kinds="1"]');
      assert.ok(details);
      assert.equal(details.hasAttribute("open"), false);
      const text = details.textContent || "";
      assert.match(text, /By Source \(3\)/);
      assert.match(text, /assistant/);
      assert.match(text, /subagent/);
      assert.match(text, /advisor/);

      dom.window.document.querySelector('[data-copy-usage-kinds="1"]').click();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(copied.length, 1);
      assert.match(copied[0], /assistant: \$0\.80 \(80\.0%\)/);
      assert.match(copied[0], /subagent: \$0\.15 \(15\.0%\)/);

      const search = dom.window.document.getElementById("usage-search");
      search.value = "nonexistent-model";
      search.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 20));
      const filteredDetails = dom.window.document.querySelector('details[data-usage-kinds="1"]');
      assert.ok(filteredDetails);
      const filteredText = filteredDetails.textContent || "";
      assert.match(filteredText, /unavailable while filtering by model/i);
      assert.equal(filteredText.includes("$0.80"), false);

      dom.window.document.querySelector('[data-copy-usage-kinds="1"]').click();
      await new Promise((r) => setTimeout(r, 20));
      assert.match(copied[1], /unavailable while filtering by model/i);
    } finally {
      dom.window.close();
    }
  });
});

describe("Status Page Usage calendar picker (#1645)", () => {
  it("opens hidden-by-default popover, marks active_days, selects single day then range, and clears", async () => {
    const { dom, fetchedUrls } = await mountStatuspageUsageDom();
    try {
      const pop = dom.window.document.getElementById("usage-calendar-popover");
      assert.equal(pop.style.display, "none");

      dom.window.document.getElementById("usage-calendar-trigger").click();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(dom.window.document.querySelector('[data-cal-day="2026-05-10"]').getAttribute("data-active-day"), "1");
      assert.equal(dom.window.document.querySelector('[data-cal-day="2026-05-11"]').getAttribute("data-active-day"), "0");

      dom.window.document.querySelector('[data-cal-day="2026-05-10"]').click();
      await new Promise((r) => setTimeout(r, 25));
      assert.ok(fetchedUrls.some((u) => u.includes("from=2026-05-10") && u.includes("to=2026-05-10")));

      dom.window.document.querySelector('[data-cal-day="2026-05-15"]').click();
      await new Promise((r) => setTimeout(r, 25));
      assert.ok(fetchedUrls.some((u) => u.includes("from=2026-05-10") && u.includes("to=2026-05-15")));
      assert.match(dom.window.location.search, /from=2026-05-10/);
      assert.match(dom.window.location.search, /to=2026-05-15/);

      dom.window.document.getElementById("usage-calendar-trigger").click();
      await new Promise((r) => setTimeout(r, 20));
      const beforeClear = fetchedUrls.length;
      dom.window.document.getElementById("usage-date-clear").click();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(dom.window.location.search.includes("from="), false);
      assert.equal(dom.window.location.search.includes("to="), false);
      assert.ok(fetchedUrls.slice(beforeClear).some((u) => u.includes("period=all") && !u.includes("from=") && !u.includes("to=")));
    } finally {
      dom.window.close();
    }
  });

  it("hydrates date range from URL params and updates via direct date inputs", async () => {
    const { dom, fetchedUrls } = await mountStatuspageUsageDom({
      url: "http://127.0.0.1:47145/?view=usage&from=2026-05-10&to=2026-05-15",
    });
    try {
      assert.ok(fetchedUrls.some((u) => u.includes("from=2026-05-10") && u.includes("to=2026-05-15")));
      assert.match(dom.window.document.getElementById("usage-calendar-trigger").textContent || "", /2026-05-10 → 2026-05-15/);

      dom.window.document.getElementById("usage-calendar-trigger").click();
      await new Promise((r) => setTimeout(r, 20));
      const fromEl = dom.window.document.getElementById("usage-date-from");
      const toEl = dom.window.document.getElementById("usage-date-to");
      fromEl.value = "2026-05-11";
      fromEl.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 20));
      toEl.value = "2026-05-14";
      toEl.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 30));
      assert.ok(fetchedUrls.some((u) => u.includes("from=2026-05-11") && u.includes("to=2026-05-14")));
    } finally {
      dom.window.close();
    }
  });

  it("requests project-scoped active_days on initial project scope and popstate navigation", async () => {
    const { dom, fetchedUrls } = await mountStatuspageUsageDom({
      url: "http://127.0.0.1:47145/?view=usage&period=all",
    });
    try {
      dom.window.document.getElementById("usage-calendar-trigger").click();
      await new Promise((r) => setTimeout(r, 20));
      const countBefore = fetchedUrls.length;
      dom.window.history.pushState({}, "", "/?view=usage&period=all&project=%2Fworkspace%2Fdemo");
      dom.window.dispatchEvent(new dom.window.PopStateEvent("popstate"));
      await new Promise((r) => setTimeout(r, 40));

      assert.ok(fetchedUrls.slice(countBefore).some((u) => u.includes("active_days_project=%2Fworkspace%2Fdemo")));
    } finally {
      dom.window.close();
    }
  });
});
