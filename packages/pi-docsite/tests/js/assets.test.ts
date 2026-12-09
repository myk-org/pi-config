/**
 * The remaining shipped browser assets: copy, theme, codelabels, callouts,
 * scrollspy and github. One behaviour each that would otherwise only show up on
 * someone's site months later (issue #876).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { jsonResponse, loadAsset } from "./dom.ts";

const page = (body: string) => `<!doctype html><html><body>${body}</body></html>`;

function click(asset: ReturnType<typeof loadAsset>, element: Element): void {
	element.dispatchEvent(new asset.window.MouseEvent("click", { bubbles: true }));
}

describe("copy.js", () => {
	const code = page("<pre><code>uvx pi-docsite</code></pre>");

	it("adds one button per code block, copies on click and does not stack on re-run", async () => {
		const copied: string[] = [];
		// runs: 2 proves the button is not duplicated on a second pass.
		const asset = loadAsset("copy.js", {
			html: code,
			runs: 2,
			clipboard: {
				writeText: (text) => {
					copied.push(text);
					return Promise.resolve();
				},
			},
		});
		const btn = asset.document.querySelector(".copy-btn") as HTMLButtonElement;
		assert.equal(asset.document.querySelectorAll(".copy-btn").length, 1);
		assert.strictEqual(btn.getAttribute("aria-label"), "Copy code");

		click(asset, btn);
		await asset.flush();

		assert.deepEqual(copied, ["uvx pi-docsite"]);
		assert.strictEqual(btn.getAttribute("aria-label"), "Copied");
		assert.ok(btn.classList.contains("copied"));

		asset.runTimers();
		assert.strictEqual(btn.getAttribute("aria-label"), "Copy code");
		assert.ok(!btn.classList.contains("copied"));
	});

	it("falls back to execCommand, then reports failure when both are unavailable", async () => {
		const fallback = loadAsset("copy.js", {
			html: code,
			clipboard: { writeText: () => Promise.reject(new Error("denied")) },
			execCommand: () => true,
		});
		const failed = loadAsset("copy.js", {
			html: code,
			clipboard: null,
			execCommand: () => false,
		});

		click(fallback, fallback.document.querySelector(".copy-btn") as HTMLButtonElement);
		await fallback.flush();
		assert.strictEqual(
			(fallback.document.querySelector(".copy-btn") as HTMLElement).getAttribute("aria-label"),
			"Copied",
		);
		// The scratch textarea must not be left in the document.
		assert.equal(fallback.document.querySelectorAll("textarea").length, 0);

		click(failed, failed.document.querySelector(".copy-btn") as HTMLButtonElement);
		await failed.flush();
		assert.strictEqual(
			(failed.document.querySelector(".copy-btn") as HTMLElement).getAttribute("aria-label"),
			"Copy failed",
		);
	});
});

describe("theme.js", () => {
	it("restores a stored theme on load and ignores values that are not themes", () => {
		const dark = loadAsset("theme.js", {
			html: page('<button id="theme-toggle"></button>'),
			storage: { theme: "dark" },
		});
		assert.strictEqual(dark.document.documentElement.getAttribute("data-theme"), "dark");

		const bogus = loadAsset("theme.js", { html: page(""), storage: { theme: "chartreuse" } });
		assert.strictEqual(bogus.document.documentElement.getAttribute("data-theme"), "light");
	});

	it("defaults to light, toggles both ways and persists the choice", () => {
		const asset = loadAsset("theme.js", { html: page('<button id="theme-toggle"></button>') });
		const root = asset.document.documentElement;
		assert.strictEqual(root.getAttribute("data-theme"), "light");

		click(asset, asset.document.getElementById("theme-toggle") as Element);
		assert.strictEqual(root.getAttribute("data-theme"), "dark");
		assert.strictEqual(asset.window.localStorage.getItem("theme"), "dark");

		// A page without a toggle survives untouched, still picking a theme.
		const bare = loadAsset("theme.js", { html: page("") });
		click(asset, asset.document.getElementById("theme-toggle") as Element);
		assert.strictEqual(root.getAttribute("data-theme"), "light");
		assert.strictEqual(asset.window.localStorage.getItem("theme"), "light");
		assert.strictEqual(bare.document.documentElement.getAttribute("data-theme"), "light");
	});
});

describe("codelabels.js", () => {
	it("labels mapped languages, falls back to raw names and skips unmarked code", () => {
		const asset = loadAsset("codelabels.js", {
			html: page(
				'<div class="code-block-wrapper"><pre><code class="language-python">x = 1</code></pre></div>' +
					'<div class="code-block-wrapper"><pre><code class="language-brainfuck">+++</code></pre></div>' +
					"<pre><code>plain</code></pre>",
			),
		});
		const labels = [...asset.document.querySelectorAll(".code-label")];
		assert.deepEqual(
			labels.map((l) => l.textContent),
			["Python", "brainfuck"],
		);
		// The label goes first inside the wrapper, not inside the <pre>.
		assert.strictEqual(labels[0]?.parentElement?.className, "code-block-wrapper");
	});
});

describe("callouts.js", () => {
	it("maps the leading bold word to a callout class", () => {
		const asset = loadAsset("callouts.js", {
			html: page(
				"<blockquote><p><strong>Note:</strong> body</p></blockquote>" +
					"<blockquote><p><strong>Warning</strong> body</p></blockquote>" +
					"<blockquote><p>no marker</p></blockquote>",
			),
		});
		const [note, warning, plain] = [...asset.document.querySelectorAll("blockquote")];
		assert.ok(note.classList.contains("callout") && note.classList.contains("callout-note"));
		assert.ok(warning.classList.contains("callout-warning"));
		assert.ok(!plain.classList.contains("callout"));
	});
});

describe("scrollspy.js", () => {
	const toc = page(
		'<div class="toc-container"><a href="#one">One</a><a href="#two">Two</a></div><h2 id="one">One</h2><h2 id="two">Two</h2>',
	);

	function at(asset: ReturnType<typeof loadAsset>, id: string, offsetTop: number): void {
		Object.defineProperty(asset.document.getElementById(id) as HTMLElement, "offsetTop", {
			value: offsetTop,
			configurable: true,
		});
	}

	it("marks the last heading scrolled past, ignoring hrefs with no target", async () => {
		const asset = loadAsset("scrollspy.js", { html: toc });
		const [one, two] = [...asset.document.querySelectorAll(".toc-container a")];
		// Unknown target: must be skipped, not crash the loop.
		(one as Element).setAttribute("href", "#gone");

		at(asset, "one", 0);
		at(asset, "two", 900);
		Object.defineProperty(asset.window, "scrollY", { value: 1000, configurable: true });
		asset.window.dispatchEvent(new asset.window.Event("scroll"));
		// jsdom's requestAnimationFrame runs on a ~16ms timer.
		await new Promise((resolve) => setTimeout(resolve, 50));

		assert.ok(two.classList.contains("active"));
		assert.ok(!one.classList.contains("active"));
	});

	it("does nothing on a page without a table of contents", () => {
		const asset = loadAsset("scrollspy.js", { html: page("<h2 id='one'>One</h2>") });
		assert.equal(asset.document.querySelectorAll(".active").length, 0);
	});
});

describe("github.js", () => {
	const shell = (repoUrl: string) =>
		page(`<a id="github-link" data-repo-url="${repoUrl}"></a><span id="github-stars"></span>`);

	it("renders the star count in compact form", async () => {
		const urls: string[] = [];
		const asset = loadAsset("github.js", {
			html: shell("https://github.com/myk-org/pi-config"),
			fetch: async (url) => {
				urls.push(url);
				return jsonResponse({ stargazers_count: 1234 });
			},
		});
		await asset.flush();

		assert.deepEqual(urls, ["https://api.github.com/repos/myk-org/pi-config"]);
		const stars = asset.document.getElementById("github-stars") as HTMLElement;
		assert.strictEqual(stars.textContent, "★ 1.2k");
		assert.match(stars.title, /1,234/);
	});

	it("stays inert and silent when the API fails or there is nothing to fetch", async () => {
		// An unreachable repo URL shape or a failing API leaves the counter alone.
		const failed = loadAsset("github.js", {
			html: shell("git@github.com:myk-org/pi-config.git"),
			fetch: () => Promise.reject(new Error("rate limited")),
		});
		await failed.flush();
		assert.strictEqual(failed.document.getElementById("github-stars")?.textContent, "");

		// No repo URL, or no target element: no fetch at all.
		let calls = 0;
		const fetchStub = async () => {
			calls++;
			return jsonResponse({ stargazers_count: 1 });
		};
		loadAsset("github.js", {
			html: page('<a id="github-link"></a><span id="github-stars"></span>'),
			fetch: fetchStub,
		});
		loadAsset("github.js", { html: page('<a id="github-link" data-repo-url="https://x"></a>'), fetch: fetchStub });
		await new Promise((resolve) => setImmediate(resolve));

		assert.equal(calls, 0);
	});
});
