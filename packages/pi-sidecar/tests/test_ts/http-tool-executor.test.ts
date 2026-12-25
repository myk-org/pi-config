import { describe, it, mock, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

import { interpolate, createHttpToolExecutor, normalizeHttpToolConfig, type HttpToolConfig } from "../../src/http-tool-executor.js";

// ---------------------------------------------------------------------------
// 1. interpolate()
// ---------------------------------------------------------------------------

describe("interpolate", () => {
  it("replaces placeholders (single, multiple, repeated) and leaves non-templates alone", () => {
    assert.equal(interpolate("Hello {name}", { name: "World" }), "Hello World");
    assert.equal(interpolate("{greeting} {name}!", { greeting: "Hi", name: "Alice" }), "Hi Alice!");
    assert.equal(interpolate("{x}+{x}={y}", { x: "1", y: "2" }), "1+1=2");
    assert.equal(interpolate("no placeholders here", { foo: "bar" }), "no placeholders here");
  });

  it("leaves unmatched placeholders as-is and stringifies non-string values", () => {
    assert.equal(interpolate("{known} and {unknown}", { known: "yes" }), "yes and {unknown}");
    assert.equal(interpolate("{a} {b}", {}), "{a} {b}");
    assert.equal(interpolate("{a} {constructor}", { a: undefined }), "{a} {constructor}");
    assert.equal(interpolate("count={n}", { n: 42 }), "count=42");
    assert.equal(interpolate("data={obj}", { obj: { key: "val" } }), 'data={"key":"val"}');
  });
});

// ---------------------------------------------------------------------------
// 2. normalizeHttpToolConfig()
// ---------------------------------------------------------------------------

describe("normalizeHttpToolConfig", () => {
  it("passes through camelCase properties and handles missing optionals", () => {
    const config = normalizeHttpToolConfig({
      method: "POST",
      url: "https://example.com",
      headers: { "X-Key": "val" },
      queryParams: { q: "test" },
      bodyTemplate: { key: "{val}" },
      timeoutMs: 5000,
    });
    assert.equal(config.method, "POST");
    assert.equal(config.url, "https://example.com");
    assert.deepEqual(config.queryParams, { q: "test" });
    assert.deepEqual(config.bodyTemplate, { key: "{val}" });
    assert.equal(config.timeoutMs, 5000);

    const minimal = normalizeHttpToolConfig({ method: "DELETE", url: "https://example.com/item" });
    assert.equal(minimal.method, "DELETE");
    assert.equal(minimal.queryParams, undefined);
    assert.equal(minimal.bodyTemplate, undefined);
    assert.equal(minimal.timeoutMs, undefined);
  });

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

  // -- Basic requests --

  it("makes GET requests with interpolated URL, query parameters, and headers", async () => {
    mockFetch("response body");

    const config: HttpToolConfig = {
      method: "GET",
      url: "https://api.example.com/users/{userId}",
      queryParams: { q: "{query}", limit: "{limit}" },
      headers: { Authorization: "Bearer {token}", "X-Request-Id": "{reqId}" },
    };
    const executor = createHttpToolExecutor(config);
    const result = await executor({ userId: "123", query: "test term", limit: "10", token: "abc123", reqId: "req-42" });

    assert.equal(result, "response body");
    const { url, options } = getFetchCall();
    assert.equal(url, "https://api.example.com/users/123?q=test+term&limit=10");
    assert.equal(options.method, "GET");
    assert.equal(options.headers.Authorization, "Bearer abc123");
    assert.equal(options.headers["X-Request-Id"], "req-42");
  });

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

  // -- Content-Type handling --

  it("defaults Content-Type to application/json for bodies but never overrides an explicit header", async () => {
    mockFetch("ok");

    const executor = createHttpToolExecutor({
      method: "POST",
      url: "https://api.example.com/items",
      bodyTemplate: '{"key": "value"}',
    });
    await executor({});
    assert.equal(getFetchCall().options.headers["Content-Type"], "application/json");

    const explicit = createHttpToolExecutor({
      method: "POST",
      url: "https://api.example.com/items",
      headers: { "Content-Type": "text/plain" },
      bodyTemplate: "raw text {data}",
    });
    await explicit({ data: "hello" });
    assert.equal(getFetchCall(1).options.headers["Content-Type"], "text/plain");
  });

  // -- Error handling --

  it("returns error strings for HTTP error status and network failure (does not throw)", async () => {
    mockFetch("Not Found", 404);
    const executor = createHttpToolExecutor({ method: "GET", url: "https://api.example.com/missing" });
    assert.equal(await executor({}), "HTTP 404: Not Found");

    globalThis.fetch = mock.fn(async () => {
      throw new Error("Connection refused");
    }) as any;
    const executor2 = createHttpToolExecutor({ method: "GET", url: "https://api.example.com/down" });
    assert.equal(await executor2({}), "HTTP request failed: Connection refused");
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

  // -- Security: URL scheme validation --

  it("allows http and https URLs", async () => {
    mockFetch("ok");
    assert.equal(await createHttpToolExecutor({ method: "GET", url: "https://api.example.com/data" })({}), "ok");
    assert.equal(await createHttpToolExecutor({ method: "GET", url: "http://internal-api.local/data" })({}), "ok");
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

  // -- Timeout --

  it("returns timeout error when request exceeds timeoutMs", async () => {
    globalThis.fetch = mock.fn(async (_url: string, init: any) => {
      // Simulate a slow request — listen for abort signal
      return new Promise<Response>((_resolve, reject) => {
        if (init?.signal) {
          init.signal.addEventListener("abort", () => {
            const err = new Error("The operation was aborted");
            err.name = "AbortError";
            reject(err);
          });
        }
      });
    }) as any;

    const config: HttpToolConfig = {
      method: "GET",
      url: "https://api.example.com/slow",
      timeoutMs: 50,
    };
    const executor = createHttpToolExecutor(config);
    const result = await executor({});

    assert.ok(result.includes("timed out"), `Should contain timeout message: ${result}`);
    assert.ok(result.includes("50ms"), `Should mention timeout duration: ${result}`);
  });

  it("passes an abort signal to fetch by default (30s timeout)", async () => {
    globalThis.fetch = mock.fn(async (_url: string, init: any) => {
      assert.ok(init.signal, "AbortController signal should be passed to fetch");
      return new Response("ok", { status: 200 });
    }) as any;

    const executor = createHttpToolExecutor({ method: "GET", url: "https://api.example.com/fast" });
    await executor({});
  });

  // -- External signal (SDK abort) --

  it("aborts immediately when external signal is already aborted", async () => {
    mockFetch("should not reach");

    const config: HttpToolConfig = {
      method: "GET",
      url: "https://api.example.com/data",
    };
    const executor = createHttpToolExecutor(config);
    const controller = new AbortController();
    controller.abort();

    const result = await executor({}, controller.signal);

    assert.equal(result, "HTTP request failed: Request aborted");
    const fetchMock = globalThis.fetch as ReturnType<typeof mock.fn>;
    assert.equal(fetchMock.mock.callCount(), 0);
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

  // -- Security: log injection prevention --

  it("sanitizes url_template in error log to prevent log injection", async () => {
    const loggedMessages: string[] = [];
    const originalError = console.error;
    console.error = (...args: any[]) => {
      loggedMessages.push(args.map(String).join(" "));
    };

    try {
      const httpConfig: HttpToolConfig = {
        method: "GET",
        url: "not-a-valid-url\r\n[sidecar] FAKE: injected=true",
      };
      const executor = createHttpToolExecutor(httpConfig);
      const result = await executor({});

      // The executor should return an error string (not throw)
      assert.ok(result.includes("HTTP request failed"), `Expected error message, got: ${result}`);

      // Verify the log was emitted
      const blockLog = loggedMessages.find((m) => m.includes("HTTP_TOOL_BLOCKED") && m.includes("invalid_url"));
      assert.ok(blockLog, `Expected HTTP_TOOL_BLOCKED log, got: ${JSON.stringify(loggedMessages)}`);

      // Verify CR/LF was stripped from the logged message
      assert.ok(!blockLog.includes("\r"), "Log should not contain CR");
      assert.ok(!blockLog.includes("\n"), "Log should not contain LF");

      // Verify the injected fake log line is not present as a separate log line
      // (CR/LF stripped means the injected text is concatenated, not on its own line)
      const separateLines = loggedMessages.filter((m) => m.includes("[sidecar] FAKE") && !m.includes("HTTP_TOOL_BLOCKED"));
      assert.equal(separateLines.length, 0, "Injected content should not appear as a separate log line");

      // Verify sanitized template is still included (without CR/LF)
      assert.ok(blockLog.includes("url_template="), "Log should include url_template field");
    } finally {
      console.error = originalError;
    }
  });
});
