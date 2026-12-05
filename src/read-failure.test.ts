import { afterEach, describe, expect, it, vi } from "vitest";
import { ReadFailure, classifyProviderRefusal, describeProviderRefusal, createReadTrace, fetchReadResponse, readEmbeddingsFailure, readHttpFailure, readJson, withReadDeadline } from "./read-failure.js";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("read-stage diagnostics", () => {
  it("shows the outstanding stage before a dependency finishes, preserving its result", async () => {
    const logs = vi.spyOn(console, "info").mockImplementation(() => {});
    let complete!: (value: object) => void;
    const payload = { content: "PRIVATE-DOCUMENT", query: "PRIVATE-QUERY" };
    const trace = createReadTrace("personal_search");
    const pending = trace.run("keyword", () => new Promise<object>(resolve => { complete = resolve; }));
    expect(logs.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
      expect.objectContaining({ event: "read_stage", operation: "personal_search", stage: "keyword", phase: "start" }),
    ]);
    complete(payload);
    expect(await pending).toBe(payload);
    const [start, end] = logs.mock.calls.map(([line]) => JSON.parse(line));
    expect(end).toMatchObject({ trace_id: start.trace_id, phase: "end", outcome: "success", elapsed_ms: expect.any(Number) });
    expect(end.elapsed_ms).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(logs.mock.calls)).not.toContain("PRIVATE-");
  });

  it("correlates stages internally without exposing exception details or altering the exception", async () => {
    const logs = vi.spyOn(console, "info").mockImplementation(() => {});
    const failure = new Error("PRIVATE-TOKEN in PRIVATE-URL");
    const trace = createReadTrace("platform_search");
    await expect(trace.run("db_query", async () => { throw failure; })).rejects.toBe(failure);
    await trace.run("db_rollback", async () => undefined);
    await createReadTrace("platform_search").run("db_connect", async () => undefined);
    const events = logs.mock.calls.map(([line]) => JSON.parse(line));
    expect(events[1]).toMatchObject({ phase: "end", outcome: "error", error_kind: "unclassified" });
    expect(new Set(events.slice(0, 4).map(row => row.trace_id)).size).toBe(1);
    expect(events[4].trace_id).not.toBe(events[0].trace_id);
    expect(JSON.stringify(events)).not.toContain("PRIVATE-");
    const allowed = new Set(["event", "trace_id", "operation", "stage", "phase", "elapsed_ms", "outcome", "error_kind"]);
    expect(events.every(row => Object.keys(row).every(key => allowed.has(key)))).toBe(true);
  });

  it("logs only the fixed failure code of a typed read error", async () => {
    const logs = vi.spyOn(console, "info").mockImplementation(() => {});
    const failure = new ReadFailure("dependency_timeout", "database");
    await expect(createReadTrace("memory_search").run("vector", async () => { throw failure; })).rejects.toBe(failure);
    expect(JSON.parse(logs.mock.calls[1][0])).toMatchObject({ error_kind: "dependency_timeout", outcome: "error" });
  });
});

describe("safe read diagnostics", () => {
  it.each([401, 403, 429, 503])("preserves status %i without provider response bodies", status => {
    const response = new Response("PRIVATE-UPSTREAM-BODY", { status, headers: { "x-github-request-id": "SAFE:123" } });
    const diagnostic = readHttpFailure(response, "github_content").toJSON();
    expect(diagnostic).toMatchObject({ status, stage: "github_content" });
    expect(JSON.stringify(diagnostic)).not.toContain("PRIVATE-UPSTREAM-BODY");
    expect(diagnostic.retryable).toBe(status === 429 || status >= 500);
  });

  it("maps error_code to auth only for dependency_access_denied, upstream for every other ReadFailure (WP-596 Ф4)", () => {
    const denied = readHttpFailure(new Response("", { status: 401 }), "github_content").toJSON();
    expect(denied).toMatchObject({ error: "dependency_access_denied", error_code: "auth" });
    const unavailable = readHttpFailure(new Response("", { status: 503 }), "github_content").toJSON();
    expect(unavailable).toMatchObject({ error: "dependency_unavailable", error_code: "upstream" });
    const rateLimited = readHttpFailure(new Response("", { status: 429 }), "github_content").toJSON();
    expect(rateLimited).toMatchObject({ error: "dependency_rate_limited", error_code: "upstream" });
  });

  it("classifies a rate-limited GitHub 403 and honors its wait instruction", () => {
    const response = new Response("", { status: 403, headers: { "retry-after": "90", "x-github-request-id": "https://private.invalid?secret=value" } });
    const diagnostic = readHttpFailure(response, "github_token").toJSON();
    expect(diagnostic).toMatchObject({ error: "dependency_rate_limited", retry_after_seconds: 90, retryable: true });
    expect(diagnostic).not.toHaveProperty("request_id");
  });

  it("never reflects arbitrary diagnostic headers, even when they resemble identifiers", () => {
    const response = new Response("", { status: 503, headers: {
      "x-request-id": "sk-synthetic-secret",
      "x-github-request-id": "ghs_synthetic_secret",
    } });
    const diagnostic = readHttpFailure(response, "github_content").toJSON();
    expect(diagnostic).not.toHaveProperty("request_id");
    expect(JSON.stringify(diagnostic)).not.toContain("synthetic");
  });

  it("bounds stalled response bodies even if the body reader ignores cancellation", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    vi.stubGlobal("fetch", vi.fn(async (_input: unknown, init: RequestInit) => {
      signal = init.signal as AbortSignal;
      return { ok: true, status: 200, json: () => new Promise(() => {}) };
    }));
    const pending = withReadDeadline("github_content", async abort => {
      const response = await fetchReadResponse("https://api.github.com/synthetic", {}, "github_content", abort);
      return readJson(response, "github_content");
    }, 50);
    const assertion = expect(pending).rejects.toMatchObject({ code: "dependency_timeout", stage: "github_content" });
    await vi.advanceTimersByTimeAsync(51);
    await assertion;
    expect(signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cleans its deadline after a successful complete response", async () => {
    vi.useFakeTimers();
    const result = await withReadDeadline("github_content", async () => ({ content: "complete" }), 50);
    expect(result).toEqual({ content: "complete" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("replaces network exception details with a safe diagnostic", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("PRIVATE-TOKEN in failing URL")));
    let error: unknown;
    try {
      await withReadDeadline("github_content", signal => fetchReadResponse("https://api.github.com/synthetic", {}, "github_content", signal));
    } catch (caught) { error = caught; }
    expect(error).toMatchObject({ code: "dependency_unavailable", stage: "github_content" });
    expect(String(error)).not.toContain("PRIVATE-TOKEN");
  });
});

describe("embeddings refusal reasons (WP-560 Ф23)", () => {
  const moderation = JSON.stringify({ error: { code: 403, message: "PRIVATE-TEXT input was flagged", metadata: { reasons: ["harassment"], flagged_input: "PRIVATE-QUERY" } } });
  const keyLimit = JSON.stringify({ error: { code: 403, message: "Key limit exceeded (weekly limit)" } });

  it.each([
    [moderation, "input_flagged"],
    [JSON.stringify({ error: { message: "Your input was flagged by moderation" } }), "input_flagged"],
    [keyLimit, "key_limit"],
    [JSON.stringify({ error: { message: "insufficient credits" } }), "key_limit"],
    [JSON.stringify({ error: { message: "Forbidden" } }), "other"],
    ["not json", "other"],
    ["", "other"],
  ])("classifies %s as %s", (body, reason) => {
    expect(classifyProviderRefusal(body)).toBe(reason);
  });

  it("reports flagged query text as a validation problem, logging only the fixed reason", async () => {
    const logs = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failure = await readEmbeddingsFailure(new Response(moderation, { status: 403 }), undefined, []);
    expect(failure.toJSON()).toMatchObject({ error: "dependency_input_rejected", stage: "embeddings", status: 403, retryable: false, error_code: "validation" });
    expect(logs.mock.calls.map(([line]) => JSON.parse(line))).toEqual([{
      event: "embeddings_refused", status: 403, reason: "input_flagged", body_shape: "json_error", body_length: moderation.length,
      content_type: "other", provider_code: "403", metadata_keys: ["reasons", "flagged_input"], edge_block: false,
      request_id: null, cf_ray: null, has_request_id: false, has_cf_ray: false, server: null, retry_after_seconds: null, has_ratelimit_headers: false,
    }]);
    expect(JSON.stringify([failure.toJSON(), logs.mock.calls])).not.toContain("PRIVATE-");
  });

  it("reports a spent platform key as a retryable upstream problem, not the user's access", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const response of [new Response(keyLimit, { status: 403 }), new Response("", { status: 402 })]) {
      expect((await readEmbeddingsFailure(response, undefined, [])).toJSON())
        .toMatchObject({ error: "dependency_quota_exhausted", retryable: true, error_code: "upstream" });
    }
  });

  it("keeps an unexplained 403 as access denied and logs it as other", async () => {
    const logs = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failure = await readEmbeddingsFailure(new Response("PRIVATE-BODY", { status: 403 }), undefined, []);
    expect(failure.toJSON()).toMatchObject({ error: "dependency_access_denied", error_code: "auth" });
    expect(JSON.parse(logs.mock.calls[0][0])).toEqual({
      event: "embeddings_refused", status: 403, reason: "other", body_shape: "not_json", body_length: 12,
      content_type: "other", provider_code: null, metadata_keys: [], edge_block: false,
      request_id: null, cf_ray: null, has_request_id: false, has_cf_ray: false, server: null, retry_after_seconds: null, has_ratelimit_headers: false,
    });
    expect(logs.mock.calls[0][0]).not.toContain("PRIVATE-");
  });

  describe("refusal body shape", () => {
    const shape = (text: string, headers: Record<string, string> = {}, truncated = false) =>
      describeProviderRefusal(new Response(text, { status: 403, headers }), { text, length: text.length, truncated, unreadable: false }, []);

    it("tells an HTML block page from an empty body, a cut-off body and a JSON error", () => {
      expect(shape("<html>PRIVATE-PAGE</html>", { "content-type": "text/html" }))
        .toMatchObject({ body_shape: "not_json", content_type: "html", provider_code: null });
      expect(shape("")).toMatchObject({ body_shape: "empty", body_length: 0 });
      expect(describeProviderRefusal(new Response("", { status: 403 }), { text: "", length: 0, truncated: false, unreadable: true }, []))
        .toMatchObject({ body_shape: "unreadable" });
      expect(shape('{"error":{"code":403,', {}, true)).toMatchObject({ body_shape: "truncated" });
      expect(shape('{"ok":false}')).toMatchObject({ body_shape: "json_no_error" });
      expect(shape('{"error":{"code":"region_blocked"}}', { "content-type": "application/json" }))
        .toMatchObject({ body_shape: "json_error", content_type: "json", provider_code: "region_blocked" });
    });

    it("reports an edge block marker and drops codes and metadata that could carry text", () => {
      const result = shape('{"error":{"code":"PRIVATE QUERY WITH SPACES","metadata":{"provider_name":"PRIVATE-NAME","unknown":"x"}}}', { "cf-mitigated": "challenge" });
      expect(result).toMatchObject({ edge_block: true, provider_code: null, metadata_keys: ["provider_name"] });
      expect(JSON.stringify(result)).not.toContain("PRIVATE");
    });

    it.each(["secret_Password", "sk-or-v1-abcdef0123", "word", ""])("keeps only snake_case codes, so %j is checked", code => {
      const expected = /^[a-z][a-z0-9_]{0,39}$/.test(code) ? code : null;
      expect(shape(JSON.stringify({ error: { code } })).provider_code).toBe(expected);
    });

    it.each(["null", '{"error":null}', '{"error":"text"}', '{"error":{"metadata":null}}', '{"error":{"metadata":[1]}}', '{"error":{"code":4.5}}'])(
      "does not throw on the odd body %s", body => {
        expect(() => shape(body)).not.toThrow();
        expect(shape(body).metadata_keys).toEqual([]);
      });

    it("marks a body longer than the read limit as truncated through readEmbeddingsFailure", async () => {
      const logs = vi.spyOn(console, "warn").mockImplementation(() => {});
      await readEmbeddingsFailure(new Response("x".repeat(5_000), { status: 403 }), undefined, []);
      expect(JSON.parse(logs.mock.calls[0][0])).toMatchObject({ body_shape: "truncated", body_length: 5_000 });
    });

    it("links the refusal to its trace and leaves a 402 body unread", async () => {
      const logs = vi.spyOn(console, "warn").mockImplementation(() => {});
      await readEmbeddingsFailure(new Response("PRIVATE-BODY", { status: 403 }), "trace-1", []);
      expect(JSON.parse(logs.mock.calls[0][0])).toMatchObject({ trace_id: "trace-1" });
      logs.mockClear();
      const paid = new Response("PRIVATE-BODY", { status: 402 });
      await readEmbeddingsFailure(paid, "trace-2", []);
      expect(paid.bodyUsed).toBe(false);
      expect(JSON.parse(logs.mock.calls[0][0])).toEqual({ event: "embeddings_refused", status: 402, reason: "key_limit", trace_id: "trace-2", trace_id_sent: true });
    });
  });

  it("does not read the body or log a refusal for rate limits and outages", async () => {
    const logs = vi.spyOn(console, "warn").mockImplementation(() => {});
    const limited = new Response(moderation, { status: 429 });
    expect((await readEmbeddingsFailure(limited, undefined, [])).code).toBe("dependency_rate_limited");
    expect(limited.bodyUsed).toBe(false);
    expect((await readEmbeddingsFailure(new Response("", { status: 503 }), undefined, [])).code).toBe("dependency_unavailable");
    expect(logs).not.toHaveBeenCalled();
  });
});
