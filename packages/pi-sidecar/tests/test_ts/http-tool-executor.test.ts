import { describe, it, mock, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

import { createHttpToolExecutor, normalizeHttpToolConfig, type HttpToolConfig } from "../../src/http-tool-executor.js";

// ---------------------------------------------------------------------------
// 2. normalizeHttpToolConfig()
// ---------------------------------------------------------------------------

describe("normalizeHttpToolConfig", () => {
  it("converts snake_case wire format to camelCase; camelCase wins when both provided", () => {
    const config = normalizeHttpToolConfig({
      method: "GET",
      url: "https://example.com",
      query_params: { q: "test" },
      body_template: '{"key": "val"}',
      timeout_ms: 10000,
    });
    assert.deepEqual(config.queryParams, { q: "test" });
    assert.equal(config.bodyTemplate, '{"key": "val"}');
    assert.equal(config.timeoutMs, 10000);

    const both = normalizeHttpToolConfig({
      method: "GET",
      url: "https://example.com",
      queryParams: { camel: "wins" },
      query_params: { snake: "loses" },
      bodyTemplate: "camel body",
      body_template: "snake body",
    });
    assert.deepEqual(both.queryParams, { camel: "wins" });
    assert.equal(both.bodyTemplate, "camel body");
  });
});

// ---------------------------------------------------------------------------
// 3. createHttpToolExecutor()
// ---------------------------------------------------------------------------

describe("createHttpToolExecutor", () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  /** Helper to create a mock fetch that returns a readable Response */
  function mockFetch(body: string, status: number = 200): void {
    globalThis.fetch = mock.fn(async () => {
      return new Response(body, { status });
    }) as any;
  }

  function getFetchCall(index: number = 0): { url: string; options: any } {
    const fetchMock = globalThis.fetch as ReturnType<typeof mock.fn>;
    const [url, options] = fetchMock.mock.calls[index].arguments;
    return { url, options };
  }

  it("sends interpolated string and object body templates", async () => {
    mockFetch("ok");

    const stringBody = createHttpToolExecutor({
      method: "POST",
      url: "https://api.example.com/items",
      bodyTemplate: '{"name": "{itemName}", "count": {itemCount}}',
    });
    await stringBody({ itemName: "widget", itemCount: 5 });
    assert.equal(getFetchCall().options.body, '{"name": "widget", "count": 5}');

    const objectBody = createHttpToolExecutor({
      method: "PUT",
      url: "https://api.example.com/items/{id}",
      bodyTemplate: { name: "{itemName}", active: true },
    });
    await objectBody({ id: "42", itemName: "updated-widget" });
    const { url, options } = getFetchCall(1);
    assert.equal(url, "https://api.example.com/items/42");
    const body = JSON.parse(options.body);
    assert.equal(body.name, "updated-widget");
    assert.equal(body.active, true);
  });

  it("handles DELETE without a body, and appends query params to URLs with existing queries or fragments", async () => {
    mockFetch("");

    const executor = createHttpToolExecutor({
      method: "DELETE",
      url: "https://api.example.com/items/{id}",
    });
    assert.equal(await executor({ id: "99" }), "");
    let { url, options } = getFetchCall();
    assert.equal(url, "https://api.example.com/items/99");
    assert.equal(options.method, "DELETE");
    assert.equal(options.body, undefined);

    const withQuery = createHttpToolExecutor({
      method: "GET",
      url: "https://api.example.com/search?base=true",
      queryParams: { q: "{query}" },
    });
    await withQuery({ query: "hello" });
    url = getFetchCall(1).url;
    assert.ok(url.startsWith("https://api.example.com/search?base=true&"), `URL should use & separator: ${url}`);
    assert.ok(url.includes("q=hello"), `URL should contain q=hello: ${url}`);

    const withFragment = createHttpToolExecutor({
      method: "GET",
      url: "https://api.example.com/docs#section",
      queryParams: { q: "{query}" },
    });
    await withFragment({ query: "test" });
    url = getFetchCall(2).url;
    assert.ok(url.includes("?q=test#section"), `Query should come before fragment: ${url}`);
    assert.ok(!url.includes("#section?"), `Fragment should not come before query: ${url}`);
  });

  // -- Security: SSRF / path traversal prevention --

  it("URI-encodes path parameters to prevent path traversal and special URL characters", async () => {
    mockFetch("ok");

    const executor = createHttpToolExecutor({
      method: "GET",
      url: "https://api.example.com/users/{userId}/profile",
    });
    await executor({ userId: "../../admin" });
    let { url } = getFetchCall();
    assert.equal(url, "https://api.example.com/users/..%2F..%2Fadmin/profile");
    assert.ok(!url.includes("../../"), "URL must not contain raw path traversal");

    const named = createHttpToolExecutor({
      method: "GET",
      url: "https://api.example.com/items/{name}",
    });
    await named({ name: "foo bar/baz?x=1&y=2#frag" });
    url = getFetchCall(1).url;
    assert.ok(!url.includes(" "), "URL must not contain raw spaces");
    assert.ok(url.includes("foo%20bar"), `URL should encode spaces: ${url}`);
    assert.ok(url.includes("%2Fbaz"), `URL should encode slashes: ${url}`);
  });

  it("keeps list, object and dot values from changing the called path", async () => {
    mockFetch("ok");
    const executor = createHttpToolExecutor({ method: "GET", url: "https://api.example.com/v1/items/{id}/details" });
    for (const id of [["/../../../admin?"], { a: "/../../../admin" }]) await executor({ id });
    for (const { arguments: [url] } of (globalThis.fetch as any).mock.calls) assert.match(new URL(url).pathname, /^\/v1\/items\/[^/]+\/details$/);

    for (const id of [".", ".."]) assert.match(await executor({ id }), /must not be '\.' or '\.\.'/);
    const split = createHttpToolExecutor({ method: "GET", url: "https://api.example.com/v1/{a}{b}" });
    assert.match(await split({ a: ".", b: "." }), /must not be/);
    assert.equal((globalThis.fetch as any).mock.callCount(), 2);
  });

  // -- Security: CRLF header injection prevention --

  it("strips CR/LF from interpolated header values", async () => {
    mockFetch("ok");

    const config: HttpToolConfig = {
      method: "GET",
      url: "https://api.example.com/data",
      headers: { "X-Custom": "value-{injected}" },
    };
    const executor = createHttpToolExecutor(config);
    await executor({ injected: "legit\r\nX-Evil: injected" });

    const { options } = getFetchCall();
    assert.equal(options.headers["X-Custom"], "value-legitX-Evil: injected");
    assert.ok(!options.headers["X-Custom"].includes("\r"), "Header must not contain CR");
    assert.ok(!options.headers["X-Custom"].includes("\n"), "Header must not contain LF");
  });

  // -- Security: JSON injection prevention in object body templates --

  it("JSON-escapes string values (quotes, backslashes, control chars) in object body templates", async () => {
    mockFetch("ok");

    const executor = createHttpToolExecutor({
      method: "POST",
      url: "https://api.example.com/items",
      bodyTemplate: { name: "{itemName}", type: "widget" },
    });
    await executor({ itemName: 'foo"bar' });
    const parsed = JSON.parse(getFetchCall().options.body);
    assert.equal(parsed.name, 'foo"bar');
    assert.equal(parsed.type, "widget");

    const tricky = createHttpToolExecutor({
      method: "POST",
      url: "https://api.example.com/items",
      bodyTemplate: { path: "{filePath}" },
    });
    await tricky({ filePath: 'C:\\Users\\test\t"hello"\nnewline' });
    assert.equal(JSON.parse(getFetchCall(1).options.body).path, 'C:\\Users\\test\t"hello"\nnewline');
    await tricky({ filePath: { name: "a" } });
    assert.equal(JSON.parse(getFetchCall(2).options.body).path, '{"name":"a"}');
  });

  it("blocks non-http/https schemes and invalid URLs without calling fetch", async () => {
    mockFetch("should not reach");

    const blocked = await createHttpToolExecutor({ method: "GET", url: "file:///etc/passwd" })({});
    assert.ok(blocked.includes("Unsupported URL scheme"), `Should block file: scheme: ${blocked}`);

    const invalid = await createHttpToolExecutor({ method: "GET", url: "not-a-url" })({});
    assert.ok(invalid.includes("Invalid URL"), `Should reject invalid URL: ${invalid}`);

    const fetchMock = globalThis.fetch as ReturnType<typeof mock.fn>;
    assert.equal(fetchMock.mock.callCount(), 0, "fetch should not be called for blocked/invalid URLs");
  });

  it("aborts when external signal fires during request", async () => {
    const externalController = new AbortController();

    globalThis.fetch = mock.fn(async (_url: string, init: any) => {
      return new Promise<Response>((_resolve, reject) => {
        if (init?.signal) {
          init.signal.addEventListener("abort", () => {
            const err = new Error("The operation was aborted");
            err.name = "AbortError";
            reject(err);
          });
        }
        // Trigger external abort after a short delay
        setTimeout(() => externalController.abort(), 10);
      });
    }) as any;

    const config: HttpToolConfig = {
      method: "GET",
      url: "https://api.example.com/slow",
      timeoutMs: 60_000, // Long timeout so it doesn't interfere
    };
    const executor = createHttpToolExecutor(config);
    const result = await executor({}, externalController.signal);

    assert.ok(result.includes("Request aborted"), `Should mention abort: ${result}`);
  });
});
