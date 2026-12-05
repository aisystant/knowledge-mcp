import { afterEach, describe, expect, it, vi } from "vitest";
import { describeProviderRefusal, embeddingsTraceHeaders, readEmbeddingsFailure } from "./read-failure.js";

// WP-560 F23: ids and rate-limit signals of a refused embeddings call (personal search path).
describe("provider ids and rate-limit signals", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  const refuse = (headers: Record<string, string>, secrets: string[] = []) => {
    const text = '{"ok":false}';
    return describeProviderRefusal(new Response(text, { status: 403, headers }), { text, length: text.length, truncated: false, unreadable: false }, secrets);
  };

  it("reports the provider request id and the Cloudflare ray when both are present", () => {
    expect(refuse({ "x-openrouter-request-id": "req-123", "cf-ray": "8a1b2c3d4e5f-FRA", server: "cloudflare" }))
      .toMatchObject({ request_id: "req-123", cf_ray: "8a1b2c3d4e5f-FRA", has_request_id: true, has_cf_ray: true, server: "cloudflare" });
    expect(refuse({ "x-request-id": "req-456" })).toMatchObject({ request_id: "req-456", has_cf_ray: false, cf_ray: null });
  });

  it("keeps absent apart from rejected: no headers gives false flags, an unsafe value gives true with null", () => {
    expect(refuse({})).toMatchObject({ request_id: null, cf_ray: null, has_request_id: false, has_cf_ray: false, server: null });
    expect(refuse({ "x-request-id": "has spaces and $", "cf-ray": "bad ray!" }))
      .toMatchObject({ request_id: null, cf_ray: null, has_request_id: true, has_cf_ray: true });
  });

  it("drops an id that echoes the api key or the query text, but still reports it was present", () => {
    const longValue = "ZZ0123456789abcdef0123456789abcdef";
    const query = "PRIVATE QUERY ABOUT MY HEALTH AND MONEY";
    const result = refuse({ "x-request-id": longValue.slice(0, 20), "cf-ray": "8a1b2c3d4e5f-FRA" }, [longValue, query]);
    expect(result).toMatchObject({ request_id: null, has_request_id: true, cf_ray: "8a1b2c3d4e5f-FRA" });
    expect(JSON.stringify(result)).not.toContain("ZZ0123");
  });

  it("drops a provider code that reflects the query, keeps an ordinary one", () => {
    const body = (code: unknown) => JSON.stringify({ error: { code } });
    const describe403 = (code: unknown, secrets: string[]) => {
      const text = body(code);
      return describeProviderRefusal(new Response(text, { status: 403 }), { text, length: text.length, truncated: false, unreadable: false }, secrets);
    };
    expect(describe403("notes", ["my private notes"]).provider_code).toBeNull();
    expect(describe403(79991234567, ["call 79991234567 now"]).provider_code).toBeNull();
    expect(describe403("region_blocked", ["my private notes"]).provider_code).toBe("region_blocked");
  });

  it("reports an unknown Server value as other, never as the raw text", () => {
    expect(refuse({ server: "SecretProxy/9.9" }).server).toBe("other");
    expect(refuse({ server: "Cloudflare" }).server).toBe("cloudflare");
  });

  it("reads Retry-After through the same parser the retry logic uses: seconds, an HTTP date, no cap", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-05T10:00:00Z"));
    expect(refuse({ "retry-after": "86400" }).retry_after_seconds).toBe(86_400);
    expect(refuse({ "retry-after": "123456789012" }).retry_after_seconds).toBe(123_456_789_012);
    expect(refuse({ "retry-after": "Sat, 05 Dec 2026 10:02:00 GMT" }).retry_after_seconds).toBe(120);
    expect(refuse({ "retry-after": "Sat, 05 Dec 2026 09:00:00 GMT" }).retry_after_seconds).toBeNull();
    expect(refuse({ "retry-after": "soon" }).retry_after_seconds).toBeNull();
    expect(refuse({}).retry_after_seconds).toBeNull();
  });

  it("reports the presence of rate-limit headers, not their values", () => {
    expect(refuse({ "x-ratelimit-remaining": "0" }).has_ratelimit_headers).toBe(true);
    expect(refuse({ ratelimit: "limit=10" }).has_ratelimit_headers).toBe(true);
    expect(refuse({ "content-type": "application/json" }).has_ratelimit_headers).toBe(false);
  });

  it("sends the trace id as X-Request-ID only when it has a safe shape", () => {
    const uuid = "0b0f6f0e-6f7d-4b6e-9c8e-1a2b3c4d5e6f";
    expect(embeddingsTraceHeaders(uuid)).toEqual({ "X-Request-ID": uuid });
    expect(embeddingsTraceHeaders("bad id with spaces")).toEqual({});
    expect(embeddingsTraceHeaders(undefined)).toEqual({});
  });

  it("drops a cf-ray that echoes the query text and a request id that echoes the query text", () => {
    const query = "PRIVATE-QUERY-ABOUT-MY-HEALTH-AND-MONEY";
    const result = refuse({ "cf-ray": query.slice(0, 30), "x-request-id": query }, [query]);
    expect(result).toMatchObject({ cf_ray: null, request_id: null, has_cf_ray: true, has_request_id: true });
    expect(JSON.stringify(result)).not.toContain("PRIVATE-QUERY");
  });

  it("checks every secret in the list, not only the first", () => {
    const first = "FIRST-SECRET-0123456789ABCDEF";
    const second = "SECOND-SECRET-0123456789ABCDEF";
    expect(refuse({ "x-request-id": second }, [first, second]).request_id).toBeNull();
    expect(refuse({ "x-request-id": first }, [first, second]).request_id).toBeNull();
    expect(refuse({ "x-request-id": "req-789" }, [first, second]).request_id).toBe("req-789");
  });

  it("reports trace_id_sent false when the trace id has an unsafe shape", async () => {
    const logs = vi.spyOn(console, "warn").mockImplementation(() => {});
    await readEmbeddingsFailure(new Response('{"ok":false}', { status: 403 }), "bad trace id", []);
    expect(JSON.parse(logs.mock.calls[0][0])).toMatchObject({ trace_id: "bad trace id", trace_id_sent: false });
  });

  it("logs whether the trace id was sent and passes the secrets through readEmbeddingsFailure", async () => {
    const logs = vi.spyOn(console, "warn").mockImplementation(() => {});
    const echoed = "ECHOECHOECHOECHO1234";
    const response = new Response('{"ok":false}', { status: 403, headers: { "x-request-id": echoed } });
    await readEmbeddingsFailure(response, "trace-ok", [echoed]);
    expect(JSON.parse(logs.mock.calls[0][0])).toMatchObject({ trace_id_sent: true, request_id: null, has_request_id: true });
    expect(logs.mock.calls[0][0]).not.toContain("ECHOECHO");
  });
});
