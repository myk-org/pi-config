/**
 * Test harness for the browser assets in `src/pi_docsite/renderer/static/`.
 *
 * The assets are shipped to every consumer as plain IIFEs with no exports, so
 * they cannot be imported: the only way to exercise one is to run it against a
 * DOM. A hand-written DOM stub would have to re-implement innerHTML parsing and
 * classList to be worth anything, so the tests use jsdom and evaluate the real
 * file in a real document. That keeps the stubs down to the two things jsdom
 * does not do: fetch and timers.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";

const staticDir = join(
	fileURLToPath(new URL(".", import.meta.url)),
	"..",
	"..",
	"src",
	"pi_docsite",
	"renderer",
	"static",
);

/** Anything the assets expect from a fetch response -- only these three fields. */
export interface FakeResponse {
	ok: boolean;
	status: number;
	json: () => Promise<unknown>;
}

export interface AssetOptions {
	/** Page markup. Must contain whatever the asset queries for. */
	html?: string;
	/** Page URL. `file:` selects the blocked-from-disk case. */
	url?: string;
	/** Stand-in for window.fetch. Defaults to one that always 404s. */
	fetch?: (url: string) => Promise<FakeResponse>;
	/** Globals set on window before the asset runs, e.g. the inlined index. */
	globals?: Record<string, unknown>;
}

export interface LoadedAsset {
	window: JSDOM["window"];
	document: Document;
	/** console.error calls the asset made, in order. */
	errors: unknown[][];
	/** Deferred timer callbacks, oldest first. Call runTimers() to fire them. */
	timers: (() => void)[];
	runTimers(): void;
	/** Let pending promise chains settle. */
	flush(): Promise<void>;
}

export function jsonResponse(data: unknown): FakeResponse {
	return { ok: true, status: 200, json: () => Promise.resolve(data) };
}

export function errorResponse(status: number): FakeResponse {
	return { ok: false, status, json: () => Promise.reject(new Error("no body")) };
}

/** Read a shipped asset and run it against a fresh document. */
export function loadAsset(name: string, options: AssetOptions = {}): LoadedAsset {
	const dom = new JSDOM(options.html ?? "<!doctype html><html><body></body></html>", {
		// "outside-only" gives window.eval without executing anything inline,
		// so the asset runs exactly as the <script> tag would run it.
		runScripts: "outside-only",
		pretendToBeVisual: true,
		url: options.url ?? "http://localhost/docs/index.html",
	});
	const { window } = dom;
	const errors: unknown[][] = [];
	const timers: (() => void)[] = [];

	window.console.error = (...args: unknown[]) => {
		errors.push(args);
	};
	window.fetch = ((input: string) =>
		options.fetch
			? options.fetch(input)
			: Promise.resolve(errorResponse(404))) as typeof window.fetch;
	window.setTimeout = ((fn: () => void) => {
		timers.push(fn);
		return 0;
	}) as unknown as typeof window.setTimeout;
	Object.assign(window, options.globals ?? {});
	const source = readFileSync(join(staticDir, name), "utf8");
	window.eval(source);

	return {
		window,
		document: window.document,
		errors,
		timers,
		runTimers: () => {
			while (timers.length) timers.shift()?.();
		},
		// Two turns: one for the fetch chain, one for the render it triggers.
		flush: async () => {
			await new Promise((resolve) => setImmediate(resolve));
			await new Promise((resolve) => setImmediate(resolve));
		},
	};
}

/** Type into the search box and fire the event search.js listens for. */
export function search(asset: LoadedAsset, query: string): void {
	const input = asset.document.querySelector(".search-modal-input") as HTMLInputElement;
	input.value = query;
	input.dispatchEvent(new asset.window.Event("input"));
}

/** Text of the search results panel, as one string. */
export function resultText(asset: LoadedAsset): string {
	const results = asset.document.querySelector(".search-modal-results");
	return results?.textContent?.trim() ?? "";
}
