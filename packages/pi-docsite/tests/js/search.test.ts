/**
 * search.js: index loading, the pending-query re-run, and the error guidance.
 *
 * The two behaviours re-run-on-settle and the error branch both landed in 4.7.2
 * with no test, so they are pinned here. The `file:` split is issue #875.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { countRenders, errorResponse, jsonResponse, loadAsset, resultText, search } from "./dom.ts";

const INDEX = [
	{ slug: "quickstart", title: "Quickstart", content: "Install and run the thing." },
	{ slug: "config", title: "Configuration", content: "Everything is a flag." },
];

// How each failure class is explained to the reader. Permanent client errors
// must not send the reader round a retry loop that never ends; transient ones
// must get retry advice. A failing server says nothing about the index file
// itself, so no status gets "rebuild" advice the reader cannot act on.
interface StatusCase {
	status: number;
	requires: RegExp;
	forbidden: RegExp[];
}

const UNRECOVERABLE: number[] = [401, 403, 400, 410];
const TRANSIENT: number[] = [408, 429, 500, 503];

const STATUS_CASES: StatusCase[] = [
	{ status: 404, requires: /not found/i, forbidden: [/No results found/] },
	...UNRECOVERABLE.map(
		(status): StatusCase => ({
			status,
			requires: /access/i,
			forbidden: [/Try again/i],
		}),
	),
	// 408 and 429 are the explicit exceptions in the client range: both clear on
	// their own, so they get the retry message, not the access one.
	...TRANSIENT.map(
		(status): StatusCase => ({
			status,
			requires: /Try again shortly/,
			// A 500 says nothing about the index file: it may be perfectly intact,
			// so "rebuild" advice cannot help there either.
			forbidden: [/access/i, ...(status === 500 ? [/rebuild/i] : [])],
		}),
	),
];

describe("search.js", () => {
	it("reports results for a query typed before the index resolved", async () => {
		let release: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const asset = loadAsset("search.js", {
			fetch: async () => {
				await gate;
				return jsonResponse(INDEX);
			},
		});

		search(asset, "quick");
		assert.match(resultText(asset), /Loading search index/);

		release?.();
		await asset.flush();
		// No second input event: the pending query re-ran by itself.
		assert.match(resultText(asset), /Quickstart/);
		assert.doesNotMatch(resultText(asset), /Loading search index/);
	});

	it("shows the failure, not a spinner, when a query was pending and the load failed", async () => {
		const asset = loadAsset("search.js", { fetch: async () => errorResponse(500) });

		search(asset, "quick");
		assert.match(resultText(asset), /Loading search index/);

		await asset.flush();
		assert.doesNotMatch(resultText(asset), /Loading search index/);
		assert.ok(asset.errors.length > 0, "the underlying error stays in the console");
	});

	for (const { status, requires, forbidden } of STATUS_CASES) {
		it(`guides the reader correctly for HTTP ${status}`, async () => {
			const asset = loadAsset("search.js", { fetch: async () => errorResponse(status) });

			search(asset, "quick");
			await asset.flush();

			const text = resultText(asset);
			// 404 gets its own dedicated sentence; every other status is quoted.
			if (status !== 404) {
				assert.match(text, new RegExp(`HTTP ${status}`), `status ${status} is reported`);
			}
			assert.match(text, requires, `status ${status} gets the right guidance`);
			for (const banned of forbidden) {
				assert.doesNotMatch(text, banned, `status ${status} must not say this`);
			}
			assert.doesNotMatch(text, /Loading search index/);
		});
	}

	it("distinguishes a network or parse failure from a server error", async () => {
		const assets = [
			{
				hint: "network",
				asset: loadAsset("search.js", {
					fetch: async () => {
						throw new TypeError("Failed to fetch");
					},
				}),
			},
			{
				hint: "malformed JSON",
				asset: loadAsset("search.js", {
					fetch: async () => ({
						ok: true,
						status: 200,
						json: () => Promise.reject(new SyntaxError("Unexpected token < in JSON")),
					}),
				}),
			},
			{ hint: "server", asset: loadAsset("search.js", { fetch: async () => errorResponse(503) }) },
		];
		const texts = new Map<string, string>();
		for (const { hint, asset } of assets) {
			search(asset, "quick");
			await asset.flush();
			texts.set(hint, resultText(asset));
		}

		assert.match(texts.get("network")!, /could not be loaded/i);
		assert.doesNotMatch(texts.get("malformed JSON")!, /Loading search index/);
		assert.ok(assets[1].asset.errors.length > 0);
		assert.notStrictEqual(texts.get("server"), texts.get("network"));
	});

	it("blames the file protocol only on a file: page (issue #875)", async () => {
		const fileAsset = loadAsset("search.js", {
			url: "file:///tmp/docs/index.html",
			fetch: async () => errorResponse(404),
		});
		search(fileAsset, "quick");
		await fileAsset.flush();
		const fileText = resultText(fileAsset);

		const httpAsset = loadAsset("search.js", { fetch: async () => errorResponse(404) });
		search(httpAsset, "quick");
		await httpAsset.flush();
		const httpText = resultText(httpAsset);

		assert.match(fileText, /served over HTTP/i);
		// Served over HTTP already: telling the reader to serve it over HTTP is
		// advice that cannot help.
		assert.doesNotMatch(httpText, /served over HTTP/i);
		assert.notStrictEqual(fileText, httpText);
	});

	it("searches the inlined index without fetching", () => {
		let fetched = false;
		const asset = loadAsset("search.js", {
			globals: { __DOCS_SEARCH_INDEX__: INDEX },
			fetch: async () => {
				fetched = true;
				return jsonResponse(INDEX);
			},
		});

		search(asset, "flag");
		assert.match(resultText(asset), /Configuration/);
		assert.equal(fetched, false);
	});

	it("re-renders only in response to a query", async () => {
		// The index arrives and nothing was typed: no render at all.
		const idle = loadAsset("search.js", { fetch: async () => jsonResponse(INDEX) });
		const idleRenders = countRenders(idle, ".search-modal-results");
		await idle.flush();
		assert.equal(idleRenders(), 0, "no query means no render");

		// A failure lands on a live query: exactly one more render.
		const failing = loadAsset("search.js", { fetch: async () => errorResponse(500) });
		const renders = countRenders(failing, ".search-modal-results");
		search(failing, "quick");
		const afterTyping = renders();
		await failing.flush();
		assert.equal(renders(), afterTyping + 1, "the rejection re-renders the pending query");
	});

	it("matches on page title, page content and case, not the other page", () => {
		const payload = [
			{ slug: "one", title: "Configuration", content: "nothing relevant" },
			{ slug: "two", title: "Other", content: "mentions coms_max_hops inside" },
		];
		for (const [query, expected] of [
			["coms_max_hops", /Other/],
			["configuration", /Configuration/],
			["CONFIG", /Configuration/],
		] as const) {
			const asset = loadAsset("search.js", { globals: { __DOCS_SEARCH_INDEX__: payload } });
			search(asset, query);
			assert.match(resultText(asset), expected);
			assert.equal(asset.document.querySelectorAll(".search-result-item").length, 1);
		}
	});
});
