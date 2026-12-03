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

async function mountStatuspageUsageDom() {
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
  const usagePayload = buildUsagePayload();

  const dom = new JSDOM(html, {
    url: "http://127.0.0.1:47145/?view=usage&period=all",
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
        const clean = String(rawUrl).split("?")[0];
        if (clean === "/api/usage") {
          return { ok: true, status: 200, json: async () => usagePayload };
        }
        if (clean === "/repos.json") {
          return { ok: true, status: 200, json: async () => ({ multi: false, hub: false, repos: [] }) };
        }
        return { ok: false, status: 404, json: async () => ({}) };
      };
    },
  });

  await new Promise((r) => setTimeout(r, 40));
  return { dom, copied };
}

describe("Status Page Usage By Source panel (#1641)", () => {
  it("renders a collapsed-by-default By Source table with all kinds", async () => {
    const { dom } = await mountStatuspageUsageDom();
    try {
      const details = dom.window.document.querySelector('details[data-usage-kinds="1"]');
      assert.ok(details, "Expected collapsible By Source <details> panel");
      assert.equal(details.hasAttribute("open"), false, "By Source panel must be collapsed by default");
      const text = details.textContent || "";
      assert.match(text, /By Source \(3\)/);
      assert.match(text, /assistant/);
      assert.match(text, /subagent/);
      assert.match(text, /advisor/);
      assert.match(text, /\$0\.15/);
      assert.match(text, /\$0\.05/);
    } finally {
      dom.window.close();
    }
  });

  it("copies formatted per-source breakdown when clicking the Copy button", async () => {
    const { dom, copied } = await mountStatuspageUsageDom();
    try {
      const btn = dom.window.document.querySelector('[data-copy-usage-kinds="1"]');
      assert.ok(btn, "Expected visible Copy button on By Source header");
      btn.click();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(copied.length, 1);
      assert.match(copied[0], /assistant: \$0\.80 \(80\.0%\)/);
      assert.match(copied[0], /subagent: \$0\.15 \(15\.0%\)/);
      assert.match(copied[0], /advisor: \$0\.05 \(5\.0%\)/);
    } finally {
      dom.window.close();
    }
  });

  it("omits unfiltered source totals when a model search filter is active", async () => {
    const { dom, copied } = await mountStatuspageUsageDom();
    try {
      const search = dom.window.document.getElementById("usage-search");
      assert.ok(search);
      search.value = "nonexistent-model";
      search.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 20));

      const details = dom.window.document.querySelector('details[data-usage-kinds="1"]');
      assert.ok(details);
      const text = details.textContent || "";
      assert.match(text, /unavailable while filtering by model/i);
      assert.equal(text.includes("$0.80"), false, "must not display conflicting unfiltered cost");

      const btn = dom.window.document.querySelector('[data-copy-usage-kinds="1"]');
      assert.ok(btn);
      btn.click();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(copied.length, 1);
      assert.match(copied[0], /unavailable while filtering by model/i);
      assert.equal(copied[0].includes("$0.80"), false);
    } finally {
      dom.window.close();
    }
  });
});
