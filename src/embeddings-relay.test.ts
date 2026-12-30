import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchEmbeddings } from "./embeddings-relay.js";
import { getEmbedding } from "./index.js";
import { personalGetEmbedding } from "./layers/personal.js";

const VECTOR = Array.from({ length: 1024 }, () => 0.5);
const QUERY = "личный вопрос человека";
const OPENROUTER = "https://openrouter.ai/api/v1/embeddings";
const RELAY = "https://iwe-llm-proxy-production.up.railway.app/v1/embeddings";
const refusal = () => new Response('{"error":"refused"}', { status: 403 });
const vector = () => new Response(JSON.stringify({ data: [{ embedding: VECTOR }] }));

function stubFetch(...answers: (() => Response)[]) {
  const mock = vi.fn(async (_url: string, _init: RequestInit) => {
    const next = answers.shift();
    if (!next) throw new Error("unexpected request");
    return next();
  });
  vi.stubGlobal("fetch", mock);
  return mock;
}
const urls = (mock: ReturnType<typeof stubFetch>) => mock.mock.calls.map(call => call[0]);

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("embeddings relay", () => {
  it.each([
    ["platform", () => getEmbedding("provider-key", QUERY, "relay-secret")],
    ["personal", () => personalGetEmbedding("provider-key", QUERY, undefined, undefined, "relay-secret")],
  ])("answers a refused %s search with the vector from the relay", async (_name, embed) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const mock = stubFetch(refusal, vector);

    expect(await embed()).toEqual(VECTOR);

    expect(urls(mock)).toEqual([OPENROUTER, RELAY]);
    const relayed = mock.mock.calls[1][1];
    expect(JSON.parse(relayed.body as string).input).toEqual([QUERY]);
    // The provider key and the trace id stay with OpenRouter.
    expect(relayed.headers).toEqual({ "Content-Type": "application/json", Authorization: "Bearer relay-secret" });
    expect(warn.mock.calls).toEqual([[JSON.stringify({ event: "embeddings_relay", outcome: 200 })]]);
  });

  it.each([200, 401, 429, 500])("leaves a direct answer %i alone", async status => {
    const mock = stubFetch(() => new Response("{}", { status }));
    expect((await fetchEmbeddings({ headers: {} }, "relay-secret")).status).toBe(status);
    expect(urls(mock)).toEqual([OPENROUTER]);
  });

  it("is off without a secret", async () => {
    const mock = stubFetch(refusal);
    expect((await fetchEmbeddings({ headers: {} })).status).toBe(403);
    expect(urls(mock)).toEqual([OPENROUTER]);
  });

  it.each([
    ["fails", () => new Response("{}", { status: 502 })],
    ["is unreachable", () => { throw new TypeError("network"); }],
  ])("returns the original refusal, still readable, when the relay %s", async (_name, relay) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    stubFetch(refusal, relay);
    const response = await fetchEmbeddings({ headers: {} }, "relay-secret");
    expect(response.status).toBe(403);
    expect(await response.text()).toBe('{"error":"refused"}');
  });

  it("reports the caller's deadline instead of the refusal", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const controller = new AbortController();
    stubFetch(refusal, () => { controller.abort(); throw new DOMException("aborted", "AbortError"); });
    await expect(fetchEmbeddings({ headers: {}, signal: controller.signal }, "relay-secret"))
      .rejects.toMatchObject({ name: "AbortError" });
  });
});
