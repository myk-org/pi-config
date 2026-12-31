/** search.js: the pending-query re-run and what a query matches. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { jsonResponse, loadAsset, resultText, search } from "./dom.ts";

const INDEX = [
	{ slug: "quickstart", title: "Quickstart", content: "Install and run the thing." },
	{ slug: "config", title: "Configuration", content: "Everything is a flag." },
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
