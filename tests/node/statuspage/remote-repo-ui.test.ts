/** Status Page UI: a repo never appears with the title or data of another one (#2138). */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { describe, it } from "node:test";

const { JSDOM } = createRequire(import.meta.url)("jsdom") as { JSDOM: new (html: string, options: object) => { window: any } };
const TEMPLATE = readFileSync(path.resolve(import.meta.dirname, "../../../scripts/statuspage/statuspage.html"), "utf8");
const SHARED_JS = readFileSync(new URL("../../../extensions/shared/ui/web-ui.js", import.meta.url), "utf8").replace(/^export /gm, "");

type Json = Record<string, any>;

function status(repo: string, extra: Json = {}): Json {
  return {
    generated_at: "2026-12-06T08:00:00Z",
    repo,
    prs: [],
    no_pr: [],
    scratch: [],
    merged: [],
    coms_peers: [],
    running_agents: [],
    open_issues: [],
    stage: null,
    attention: [{ issue: 5, title: `Note of ${repo}`, why: "x" }],
    summary: { open: 0, ready_for_user: 0 },
    ...extra,
  };
}

const localRepo: Json = { slug: "first", label: "first", name: "example-org/first", path: "/srv/first", summary: {} };
const remoteRepo = (state: string): Json => ({
  slug: "second-build-host",
  label: "second",
  name: "example-org/second",
  path: "/home/dev/second",
  summary: {},
  remote: { machine: "build-host", origin: "github.com/example-org/second", state, disconnected_at: "2026-12-06T07:00:00Z" },
  remote_sessions: { count: state === "connected" ? 1 : 0, machines: state === "connected" ? ["build-host"] : [] },
});

const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

/** Load the page with a fake server; `answers` maps a URL path to its JSON (missing: 404). */
async function open(repos: Json[], answers: Record<string, Json | (() => Promise<Json>)>, query = "", hubInfo: Json = {}) {
  const html = TEMPLATE.replace("__DATA__", JSON.stringify(status("example-org/first"))).replace("__SHARED_WEB_UI_JS__", () => SHARED_JS).replace(/__[A-Z_]+__/g, "");
  const calls: string[] = [];
  const onEvent: Record<string, () => void> = {};
  const { window } = new JSDOM(html, {
    url: `http://127.0.0.1:47145/${query}`,
    runScripts: "dangerously",
    beforeParse(w: any) {
      w.EventSource = class {
        addEventListener(name: string, handler: () => void) { onEvent[name] = handler; }
        close() {}
      };
      w.setInterval = () => 0;
      w.matchMedia = () => ({ matches: false, addEventListener() {} });
      w.fetch = async (rawUrl: string) => {
        const url = String(rawUrl).split("?")[0]!;
        calls.push(url);
        const answer = url === "/repos.json" ? { multi: true, hub: true, repos, ...hubInfo } : answers[url];
        if (!answer) return { ok: false, status: 404, json: async () => ({ error: "not found" }) };
        if (typeof answer === "object" && answer.failWith) return { ok: false, status: answer.failWith, json: async () => ({ error: answer.error }) };
        const body = typeof answer === "function" ? await answer() : answer;
        return { ok: true, status: 200, json: async () => body };
      };
    },
  });
  await flush();
  const text = (id: string) => String(window.document.getElementById(id).textContent);
  return {
    calls,
    text,
    title: () => String(window.document.title),
    query: (selector: string) => window.document.querySelector(selector),
    click: async (selector: string) => {
      window.document.querySelector(selector).click();
      await flush();
    },
    event: async (name: string) => { onEvent[name]!(); await flush(); },
    press: (key: string) => window.document.activeElement.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true })),
    /** The names of the links to other pages that can be followed. */
    links: () => [...window.document.querySelectorAll("#services a[href]")].map((link: any) => link.textContent),
    goBack: async (search: string) => {
      window.history.replaceState(null, "", search);
      window.dispatchEvent(new window.PopStateEvent("popstate"));
      await flush();
    },
    close: () => window.close(),
  };
}

const FIRST = { "/r/first/status.json": status("example-org/first") };

describe("Status Page with repos of other machines", () => {
  it("clears the page at once when another repo is selected", async (t) => {
    let finish = (_v: Json) => {};
    const page = await open([localRepo, remoteRepo("connected")], {
      ...FIRST,
      "/r/second-build-host/status.json": () => new Promise<Json>((resolve) => (finish = resolve)),
    });
    t.after(page.close);
    await page.click('.repo-tab[data-repo-slug="second-build-host"]');
    assert.match(page.title(), /example-org\/second/);
    assert.equal(page.text("attention").includes("example-org/first"), false);
    finish(status("example-org/second"));
  });

  it("drops the answer of a refresh when another repo was selected meanwhile", async (t) => {
    let finish = (_v: Json) => {};
    const page = await open([localRepo, remoteRepo("connected")], {
      ...FIRST,
      "/r/second-build-host/status.json": status("example-org/second"),
      "/r/first/refresh": () => new Promise<Json>((resolve) => (finish = resolve)),
    });
    t.after(page.close);
    await page.click("#refresh");
    await page.click('.repo-tab[data-repo-slug="second-build-host"]');
    finish(status("example-org/first"));
    await flush();
    assert.match(page.title(), /example-org\/second/);
  });
});
