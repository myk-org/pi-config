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
	it("places the copy button in .code-header when wrapped in .code-block and wires data-copy-text", async () => {
		const copied: string[] = [];
		const asset = loadAsset("copy.js", {
			html: page(
				'<div class="code-block"><div class="code-header"><span class="code-lang">bash</span></div><pre><code>echo hi</code></pre></div>' +
					'<button class="install-copy" data-copy-text="pi install npm:pkg">Copy</button>',
			),
			runs: 2,
			clipboard: {
				writeText: (text) => {
					copied.push(text);
					return Promise.resolve();
				},
			},
		});
		const headerBtn = asset.document.querySelector(".code-header .copy-btn") as HTMLButtonElement;
		assert.ok(headerBtn);
		assert.equal(asset.document.querySelectorAll(".code-header .copy-btn").length, 1);

		click(asset, headerBtn);
		const installBtn = asset.document.querySelector(".install-copy") as HTMLButtonElement;
		// Rapid double-click must not latch "Copied" as the permanent label.
		click(asset, installBtn);
		await asset.flush();
		click(asset, installBtn);
		await asset.flush();
		asset.runTimers();

		assert.strictEqual(installBtn.textContent, "Copy");
		assert.deepEqual(copied, ["echo hi", "pi install npm:pkg", "pi install npm:pkg"]);
	});
});

describe("theme.js", () => {
	it("restores a stored theme on load and ignores values that are not themes", () => {
		const light = loadAsset("theme.js", {
			html: page('<button id="theme-toggle"></button>'),
			storage: { theme: "light" },
		});
		assert.strictEqual(light.document.documentElement.getAttribute("data-theme"), "light");

		const bogus = loadAsset("theme.js", { html: page(""), storage: { theme: "chartreuse" } });
		assert.strictEqual(bogus.document.documentElement.getAttribute("data-theme"), "dark");
	});

	it("defaults to dark, toggles both ways and persists the choice", () => {
		const asset = loadAsset("theme.js", { html: page('<button id="theme-toggle"></button>') });
		const root = asset.document.documentElement;
		assert.strictEqual(root.getAttribute("data-theme"), "dark");

		click(asset, asset.document.getElementById("theme-toggle") as Element);
		assert.strictEqual(root.getAttribute("data-theme"), "light");
		assert.strictEqual(asset.window.localStorage.getItem("theme"), "light");

		// A page without a toggle survives untouched, still picking a theme.
		const bare = loadAsset("theme.js", { html: page("") });
		click(asset, asset.document.getElementById("theme-toggle") as Element);
		assert.strictEqual(root.getAttribute("data-theme"), "dark");
		assert.strictEqual(asset.window.localStorage.getItem("theme"), "dark");
		assert.strictEqual(bare.document.documentElement.getAttribute("data-theme"), "dark");
	});
});

describe("codelabels.js", () => {
	it("labels mapped languages, falls back to raw names, skips .code-block and unmarked code", () => {
		const asset = loadAsset("codelabels.js", {
			html: page(
				'<div class="code-block-wrapper"><pre><code class="language-python">x = 1</code></pre></div>' +
					'<div class="code-block-wrapper"><pre><code class="language-brainfuck">+++</code></pre></div>' +
					'<div class="code-block"><div class="code-header"><span>bash</span></div><pre><code class="language-bash">ls</code></pre></div>' +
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

	it("uses bounding rect position so headings inside positioned .step wrappers do not falsely activate at scrollY=0", async () => {
		const asset = loadAsset("scrollspy.js", {
			html: page(
				'<div class="toc-container"><a href="#first">First</a><a href="#step-4">Step 4</a></div>' +
					'<h2 id="first">First</h2><div class="step"><h3 id="step-4">Step 4</h3></div>',
			),
		});
		const first = asset.document.getElementById("first") as HTMLElement;
		const step4 = asset.document.getElementById("step-4") as HTMLElement;
		// Simulate real browser: offsetTop=0 inside relative .step, real rect.top=1400.
		Object.defineProperty(step4, "offsetTop", { value: 0, configurable: true });
		first.getBoundingClientRect = () => ({ top: 120, height: 30, width: 400 } as DOMRect);
		step4.getBoundingClientRect = () => ({ top: 1400, height: 24, width: 400 } as DOMRect);

		Object.defineProperty(asset.window, "scrollY", { value: 0, configurable: true });
		asset.window.dispatchEvent(new asset.window.Event("scroll"));
		await new Promise((resolve) => setTimeout(resolve, 50));

		const [firstLink, step4Link] = [...asset.document.querySelectorAll(".toc-container a")];
		assert.ok(firstLink.classList.contains("active"));
		assert.ok(!step4Link.classList.contains("active"));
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
