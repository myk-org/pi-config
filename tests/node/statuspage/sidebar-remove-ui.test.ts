/**
 * JSDOM UI tests for Status Page hub sidebar repo removal (#1677).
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

interface RepoFixture {
  slug: string;
  label: string;
  name: string;
  path: string;
  summary: { open: number; qodo_approved: number; failing_check: number; ready_for_user: number };
  remote_sessions?: { count: number; machines: string[] };
}

function makeStatusPayload(repoName: string, prNumber?: number) {
  return {
    generated_at: "2026-12-06T08:00:00Z",
    repo: repoName,
    prs: prNumber
      ? [
          {
            number: prNumber,
            title: `PR #${prNumber} in ${repoName}`,
            branch: `feat/pr-${prNumber}`,
            head_short: "abc1234",
            ready_for_user: false,
          },
        ]
      : [],
    no_pr: [],
    scratch: [],
    merged: [],
    coms_peers: [],
    running_agents: [],
    open_issues: [],
    stage: null,
    attention: [],
    summary: { open: prNumber ? 1 : 0, qodo_approved: 0, failing_check: 0, ready_for_user: 0 },
  };
}

function renderTemplate(initialPayload: Record<string, unknown>): string {
  const tpl = readFileSync(STATUSPAGE_HTML, "utf8");
  return tpl
    .replace("__TITLE__", `${String(initialPayload.repo || "Projects")} — PR status`)
    .replace("__FAVICON__", "data:image/svg+xml,%3Csvg%3E%3C/svg%3E")
    .replace("__SHARED_THEME_CSS__", "")
    .replace("__HEADING__", `${String(initialPayload.repo || "Projects")} PR status`)
    .replace("__META__", "")
    .replace("__DATA__", JSON.stringify(initialPayload).replace(/<\//g, "<\\/"))
    .replace("__PODMAN_BUILD__", "")
    .replace("__STAGE__", "")
    .replace("__ATTENTION__", "")
    .replace("__CARDS__", "")
    .replace("__NO_PR__", "")
    .replace("__RUNNING_AGENTS__", "")
    .replace("__COMS_PEERS__", "")
    .replace("__OPEN_ISSUES__", "")
    .replace("__MERGED__", "");
}

function mountHubDom(opts: {
  repos: RepoFixture[];
  statuses: Record<string, Record<string, unknown>>;
  hub?: boolean;
  url?: string;
  onBeforeDeleteResolve?: (slug: string, triggerSseRepos: () => void) => Promise<void> | void;
}) {
  let currentRepos = opts.repos.map((r) => ({ ...r }));
  const deleteCalls: string[] = [];
  let confirmDialogCalled = false;
  let onReposEvent: (() => void) | null = null;
  const initialSlug = opts.repos[0]?.slug ?? "";
  const initialData = (initialSlug && opts.statuses[initialSlug]) || makeStatusPayload("Projects");
  const html = renderTemplate(initialData);

  const dom = new JSDOM(html, {
    url: opts.url ?? "http://127.0.0.1:47145/",
    runScripts: "dangerously",
    beforeParse(window: Record<string, unknown>) {
      window.confirm = () => {
        confirmDialogCalled = true;
        return true;
      };
      window.EventSource = class MockEventSource {
        readyState = 1;
        addEventListener(type: string, fn: () => void) {
          if (type === "repos") onReposEvent = fn;
        }
        close() {}
      };
      (window.EventSource as any).CLOSED = 2;
      window.setInterval = () => 0;
      window.fetch = async (rawUrl: string, init?: { method?: string }) => {
        const clean = String(rawUrl).split("?")[0];
        const method = String(init?.method || "GET").toUpperCase();
        if (method === "DELETE" && clean.startsWith("/api/repos/")) {
          const slug = decodeURIComponent(clean.slice("/api/repos/".length));
          deleteCalls.push(slug);
          const before = currentRepos.length;
          currentRepos = currentRepos.filter((r) => r.slug !== slug);
          if (opts.onBeforeDeleteResolve) {
            await opts.onBeforeDeleteResolve(slug, () => onReposEvent?.());
          }
          if (currentRepos.length === before) {
            return { ok: false, status: 404, json: async () => ({ error: "unknown repo" }) };
          }
          return { ok: true, status: 200, json: async () => ({ ok: true, removed: slug }) };
        }
        if (clean === "/repos.json") {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              multi: opts.hub !== false,
              hub: opts.hub !== false,
              repos: currentRepos,
            }),
          };
        }
        if (clean === "/api/usage") {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              period: "today",
              date_range: { from: null, to: null },
              active_days: [],
              generated_at: "2026-12-06T08:00:00Z",
              db_stats: { files_indexed: 0, files_updated: 0, sync_ms: 0.1 },
              totals: {
                cost_usd: 0,
                input_tokens: 0,
                output_tokens: 0,
                cache_read_tokens: 0,
                cache_write_tokens: 0,
                reasoning_tokens: 0,
                total_tokens: 0,
                cache_hit_pct: 0,
                turns: 0,
                sessions: 0,
                projects: 0,
              },
              models: [],
              kinds: [],
              projects: [],
            }),
          };
        }
        const m = clean.match(/^\/r\/([^/]+)\/status\.json$/);
        if (m) {
          const slug = decodeURIComponent(m[1]);
          const data = opts.statuses[slug];
          if (data) return { ok: true, status: 200, json: async () => data };
        }
        return { ok: false, status: 404, json: async () => ({}) };
      };
    },
  });

  return {
    dom,
    deleteCalls,
    wasWindowConfirmCalled: () => confirmDialogCalled,
    triggerSseRepos: () => onReposEvent?.(),
    setServerRepos: (next: RepoFixture[]) => {
      currentRepos = next.map((r) => ({ ...r }));
    },
  };
}

const flush = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));

describe("Status Page hub sidebar repo removal (#1677)", () => {
  const repoAlpha: RepoFixture = {
    slug: "alpha",
    label: "alpha",
    name: "acme/alpha",
    path: "/workspace/alpha",
    summary: { open: 1, qodo_approved: 0, failing_check: 0, ready_for_user: 0 },
  };
  const repoBeta: RepoFixture = {
    slug: "beta",
    label: "beta",
    name: "acme/beta",
    path: "/workspace/beta",
    summary: { open: 1, qodo_approved: 0, failing_check: 0, ready_for_user: 0 },
  };

  it("renders × button in hub mode, opens inline Remove? without switching tabs, and cancels on Escape or blur", async () => {
    const ctx = mountHubDom({
      repos: [repoAlpha, repoBeta],
      statuses: {
        alpha: makeStatusPayload("acme/alpha", 11),
        beta: makeStatusPayload("acme/beta", 22),
      },
    });
    const doc = ctx.dom.window.document;
    try {
      await flush();

      // Both hub repo rows render an × remove button; alpha is active
      const alphaRemove = doc.querySelector('[data-repo-remove="alpha"]');
      const betaRemove = doc.querySelector('[data-repo-remove="beta"]');
      assert.ok(alphaRemove, "expected × remove button on alpha row");
      assert.ok(betaRemove, "expected × remove button on beta row");
      assert.ok(doc.querySelector('.repo-tab[data-repo-slug="alpha"].active'), "alpha should start active");

      // Clicking × on beta opens inline Remove? without switching active tab or calling window.confirm
      betaRemove.click();
      assert.equal(ctx.wasWindowConfirmCalled(), false, "must not call window.confirm()");
      assert.equal(ctx.deleteCalls.length, 0, "first click must only open confirmation");
      assert.ok(doc.querySelector('.repo-tab[data-repo-slug="alpha"].active'), "clicking × must not switch tabs");
      const betaConfirm = doc.querySelector('[data-repo-remove-confirm="beta"]');
      assert.ok(betaConfirm, "expected inline Remove? confirmation button for beta");
      assert.equal(betaConfirm.textContent.trim(), "Remove?");

      // Escape cancels confirmation and restores × without deleting
      doc.dispatchEvent(new ctx.dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      assert.equal(doc.querySelector('[data-repo-remove-confirm="beta"]'), null);
      assert.ok(doc.querySelector('[data-repo-remove="beta"]'), "× button should be restored after Escape");
      assert.equal(ctx.deleteCalls.length, 0);

      // Re-open confirmation and cancel via blur
      doc.querySelector('[data-repo-remove="beta"]').click();
      const betaConfirm2 = doc.querySelector('[data-repo-remove-confirm="beta"]');
      assert.ok(betaConfirm2);
      betaConfirm2.dispatchEvent(new ctx.dom.window.Event("blur"));
      assert.equal(doc.querySelector('[data-repo-remove-confirm="beta"]'), null);
      assert.ok(doc.querySelector('[data-repo-remove="beta"]'), "× button should be restored after blur");
      assert.equal(ctx.deleteCalls.length, 0);
    } finally {
      ctx.dom.window.close();
    }
  });

  it("sends DELETE /api/repos/<slug>, switches cleanly to next repo when active is removed, and falls back to empty state", async () => {
    const ctx = mountHubDom({
      repos: [repoAlpha, repoBeta],
      statuses: {
        alpha: makeStatusPayload("acme/alpha", 11),
        beta: makeStatusPayload("acme/beta", 22),
      },
    });
    const doc = ctx.dom.window.document;
    try {
      await flush();
      assert.ok(doc.getElementById("page-title").textContent.includes("acme/alpha"));

      // Remove active repo (alpha) -> switches cleanly to beta
      doc.querySelector('[data-repo-remove="alpha"]').click();
      doc.querySelector('[data-repo-remove-confirm="alpha"]').click();
      await flush();

      assert.deepEqual(ctx.deleteCalls, ["alpha"]);
      assert.equal(doc.querySelector('[data-repo-slug="alpha"]'), null, "removed repo must disappear from #repo-tabs");
      assert.ok(doc.querySelector('.repo-tab[data-repo-slug="beta"].active'), "beta should become the active repo");
      assert.ok(doc.getElementById("page-title").textContent.includes("acme/beta"));
      assert.ok(doc.getElementById("prs").textContent.includes("PR #22 in acme/beta"));

      // Remove last remaining repo (beta) -> clean empty state
      doc.querySelector('[data-repo-remove="beta"]').click();
      doc.querySelector('[data-repo-remove-confirm="beta"]').click();
      await flush();

      assert.deepEqual(ctx.deleteCalls, ["alpha", "beta"]);
      assert.ok(doc.getElementById("repo-tabs").textContent.includes("No projects registered yet."));
      assert.equal(doc.getElementById("page-title").textContent.includes("acme/beta"), false);
      assert.equal(doc.getElementById("prs").textContent.includes("PR #22"), false);
    } finally {
      ctx.dom.window.close();
    }
  });

  it("keeps Usage view active when removing a sidebar repo and omits × in single-repo non-hub mode", async () => {
    const usageCtx = mountHubDom({
      repos: [repoAlpha, repoBeta],
      statuses: {
        alpha: makeStatusPayload("acme/alpha", 11),
        beta: makeStatusPayload("acme/beta", 22),
      },
      url: "http://127.0.0.1:47145/?view=usage",
    });
    try {
      await flush();
      const doc = usageCtx.dom.window.document;
      assert.equal(doc.getElementById("usage-view").style.display, "flex");
      assert.equal(doc.getElementById("status-view").style.display, "none");

      doc.querySelector('[data-repo-remove="alpha"]').click();
      doc.querySelector('[data-repo-remove-confirm="alpha"]').click();
      await flush();

      assert.deepEqual(usageCtx.deleteCalls, ["alpha"]);
      assert.equal(doc.getElementById("usage-view").style.display, "flex", "Usage view must stay active");
      assert.equal(doc.getElementById("status-view").style.display, "none", "Status view must stay hidden");
      assert.equal(doc.querySelector('[data-repo-slug="alpha"]'), null);
      assert.ok(doc.querySelector('[data-repo-slug="beta"]'));
    } finally {
      usageCtx.dom.window.close();
    }

    const sseCtx = mountHubDom({
      repos: [repoAlpha, repoBeta],
      statuses: {
        alpha: makeStatusPayload("acme/alpha", 11),
        beta: makeStatusPayload("acme/beta", 22),
      },
    });
    try {
      await flush();
      const doc = sseCtx.dom.window.document;
      assert.ok(doc.querySelector('[data-repo-slug="alpha"]'));
      assert.ok(doc.querySelector('[data-repo-slug="beta"]'));
      sseCtx.setServerRepos([repoBeta]);
      sseCtx.triggerSseRepos();
      await flush();
      assert.equal(doc.querySelector('[data-repo-slug="alpha"]'), null, "SSE repos event must sync removal");
      assert.ok(doc.querySelector('.repo-tab[data-repo-slug="beta"].active'), "SSE removal must switch active repo");
      assert.equal(sseCtx.dom.window.location.search, "?repo=beta");
      assert.equal(sseCtx.dom.window.localStorage.getItem("work-status-active-repo"), "beta");
    } finally {
      sseCtx.dom.window.close();
    }

    // SSE repos event arriving before DELETE resolves must still update URL and localStorage cleanly
    const raceCtx = mountHubDom({
      repos: [repoAlpha, repoBeta],
      statuses: {
        alpha: makeStatusPayload("acme/alpha", 11),
        beta: makeStatusPayload("acme/beta", 22),
      },
      url: "http://127.0.0.1:47145/?repo=alpha",
      onBeforeDeleteResolve: async (_slug, fireSse) => {
        fireSse();
        await flush(25);
      },
    });
    try {
      await flush();
      const doc = raceCtx.dom.window.document;
      raceCtx.dom.window.localStorage.setItem("work-status-active-repo", "alpha");
      doc.querySelector('[data-repo-remove="alpha"]').click();
      doc.querySelector('[data-repo-remove-confirm="alpha"]').click();
      await flush(80);
      assert.deepEqual(raceCtx.deleteCalls, ["alpha"]);
      assert.equal(raceCtx.dom.window.location.search, "?repo=beta");
      assert.equal(raceCtx.dom.window.localStorage.getItem("work-status-active-repo"), "beta");
      assert.ok(doc.querySelector('.repo-tab[data-repo-slug="beta"].active'));
    } finally {
      raceCtx.dom.window.close();
    }

    const singleCtx = mountHubDom({
      repos: [repoAlpha],
      statuses: { alpha: makeStatusPayload("acme/alpha", 11) },
      hub: false,
    });
    try {
      await flush();
      assert.equal(
        singleCtx.dom.window.document.querySelector("[data-repo-remove]"),
        null,
        "single-repo non-hub mode must not render remove buttons",
      );
    } finally {
      singleCtx.dom.window.close();
    }
  });

  it("renders compact remote machine badge with tooltip when remote_sessions count is positive", async () => {
    const ctx = mountHubDom({
      repos: [
        {
          ...repoAlpha,
          remote_sessions: { count: 1, machines: ["mediaserver"] },
        },
        repoBeta,
      ],
      statuses: {
        alpha: makeStatusPayload("acme/alpha", 11),
        beta: makeStatusPayload("acme/beta", 22),
      },
    });
    try {
      await flush();
      const doc = ctx.dom.window.document;
      const alphaTab = doc.querySelector('.repo-tab[data-repo-slug="alpha"]');
      assert.ok(alphaTab);
      const badge = alphaTab.querySelector('[data-repo-remote="true"]');
      assert.ok(badge, "expected [data-repo-remote='true'] badge on alpha repo tab");
      assert.equal(badge.textContent.trim(), "⇄ mediaserver");
      assert.ok(badge.getAttribute("title")?.includes("mediaserver"));
    } finally {
      ctx.dom.window.close();
    }
  });

  it("omits remote machine badge when remote_sessions count is zero", async () => {
    const ctx = mountHubDom({
      repos: [
        {
          ...repoAlpha,
          remote_sessions: { count: 0, machines: [] },
        },
        repoBeta,
      ],
      statuses: {
        alpha: makeStatusPayload("acme/alpha", 11),
        beta: makeStatusPayload("acme/beta", 22),
      },
    });
    try {
      await flush();
      const doc = ctx.dom.window.document;
      const alphaTab = doc.querySelector('.repo-tab[data-repo-slug="alpha"]');
      assert.ok(alphaTab);
      assert.equal(alphaTab.querySelector("[data-repo-remote]"), null);
    } finally {
      ctx.dom.window.close();
    }
  });

  it("formats multi-machine remote badge with overflow count in hub sidebar", async () => {
    const ctx = mountHubDom({
      repos: [
        {
          ...repoAlpha,
          remote_sessions: { count: 3, machines: ["alpha", "beta"] },
        },
        repoBeta,
      ],
      statuses: {
        alpha: makeStatusPayload("acme/alpha", 11),
        beta: makeStatusPayload("acme/beta", 22),
      },
    });
    try {
      await flush();
      const doc = ctx.dom.window.document;
      const alphaTab = doc.querySelector('.repo-tab[data-repo-slug="alpha"]');
      assert.ok(alphaTab);
      const badge = alphaTab.querySelector('[data-repo-remote="true"]');
      assert.ok(badge, "expected multi-machine remote badge");
      assert.equal(badge.textContent.trim(), "⇄ alpha +1");
      const title = badge.getAttribute("title") ?? "";
      assert.ok(title.includes("alpha"), `expected alpha in tooltip: ${title}`);
      assert.ok(title.includes("beta"), `expected beta in tooltip: ${title}`);
    } finally {
      ctx.dom.window.close();
    }
  });

  it("keeps the live single-repo remote badge across status renders", async () => {
    const staleStatus = {
      ...makeStatusPayload("acme/alpha", 11),
      remote_sessions: { count: 9, machines: ["stale-host"] },
    };
    const ctx = mountHubDom({
      repos: [
        {
          ...repoAlpha,
          remote_sessions: { count: 1, machines: ["live-host"] },
        },
      ],
      statuses: { alpha: staleStatus },
      hub: false,
    });
    try {
      await flush();
      const doc = ctx.dom.window.document;
      const badge = doc.querySelector('[data-repo-remote="true"]');
      assert.ok(badge, "expected live remote badge on single-repo tab");
      assert.equal(badge.textContent.trim(), "⇄ live-host");

      (ctx.dom.window as any).render();
      await flush();
      const rerendered = doc.querySelector('[data-repo-remote="true"]');
      assert.ok(rerendered, "expected remote badge after a status render");
      assert.equal(rerendered.textContent.trim(), "⇄ live-host");
    } finally {
      ctx.dom.window.close();
    }
  });
});
