import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { BadRouteParamError, routeMatch, sanitizeForLog } from "../../src/index.js";

describe("routeMatch", () => {
  it("extracts multiple params", () => {
    const result = routeMatch("/a/foo/b/bar", "/a/:x/b/:y");
    assert.ok(result);
    assert.equal(result.x, "foo");
    assert.equal(result.y, "bar");
  });

  it("rejects wrong path length (too few segments)", () => {
    const result = routeMatch("/sessions/abc", "/sessions/:id/prompt");
    assert.equal(result, null);
  });

  it("strips query string before matching", () => {
    const result = routeMatch("/sessions/xyz/prompt?timeout=30", "/sessions/:id/prompt");
    assert.ok(result);
    assert.equal(result.id, "xyz");
  });

  it("decodes percent-encoded :provider segments", () => {
    const result = routeMatch("/models/weird%2Fprovider/status", "/models/:provider/status");
    assert.ok(result);
    assert.equal(result.provider, "weird/provider");
  });

  it("throws BadRouteParamError for malformed percent-encoding in a param", () => {
    assert.throws(
      () => routeMatch("/models/bad%2/status", "/models/:provider/status"),
      (err: unknown) =>
        err instanceof BadRouteParamError && err.statusCode === 400 && /percent-encoding/.test(err.message),
    );
  });

  it("throws BadRouteParamError when a decoded param contains control characters (log-injection)", () => {
    assert.throws(
      () => routeMatch("/models/evil%0Aprovider/status", "/models/:provider/status"),
      (err: unknown) => err instanceof BadRouteParamError && err.statusCode === 400,
    );
    assert.throws(
      () => routeMatch("/sessions/abc%0Did/prompt", "/sessions/:id/prompt"),
      (err: unknown) => err instanceof BadRouteParamError && err.statusCode === 400,
    );
  });
});

describe("sanitizeForLog", () => {
  it("escapes ASCII control characters for single-line logs", () => {
    assert.equal(sanitizeForLog("ok-id"), "ok-id");
    assert.equal(sanitizeForLog("a\nb"), "a\\x0ab");
    assert.equal(sanitizeForLog("a\rb"), "a\\x0db");
  });

  it("escapes comma and equals so key=value log fields cannot be forged", () => {
    assert.equal(sanitizeForLog("a,b=c"), "a\\x2cb\\x3dc");
  });
});
