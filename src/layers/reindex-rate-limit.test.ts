// A full rebuild that hits GitHub's rate limit pauses until the reset and carries on, instead of
// failing every remaining file (WP-589 F31: on 24.12.2026 a 7568-file rebuild failed 1579 files
// on 403 and never finished). Same mocked neon()/fetch harness as reindex.test.ts.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

let queryQueue: (unknown[] | Error)[] = [];
let sqlCalls: unknown[][] = [];

function makeMockSql() {
  const sql = ((...args: unknown[]) => {
    sqlCalls.push(args);
    const next = queryQueue.shift() ?? [];
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  }) as unknown as {
    (...args: unknown[]): Promise<unknown[]>;
    unsafe: (v: string) => string;
    transaction: (queries: Promise<unknown>[]) => Promise<unknown[]>;
  };
  sql.unsafe = (v: string) => v;
  sql.transaction = (queries: Promise<unknown>[]) => Promise.all(queries);
  return sql;
}

vi.mock("@neondatabase/serverless", () => ({ neon: vi.fn(() => makeMockSql()) }));

vi.mock("./personal.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./personal.js")>();
  return { ...actual, getInstallationToken: vi.fn().mockResolvedValue("ghs_fake_installation_token") };
});

import {
  githubRateLimitWaitSeconds,
  personalReindexFiles,
  handleQueue,
  getReindexJobStatus,
  startReindexJob,
  MAX_RATE_LIMIT_PAUSE_MS,
  type ReindexEnv,
  type ReindexBatchMessage,
} from "./reindex.js";
import { getInstallationToken } from "./personal.js";

const USER_ID = "11111111-1111-1111-1111-111111111111";
const ENV: ReindexEnv = { DATABASE_URL: "postgres://fake", OPENROUTER_API_KEY: "k", GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: "fake" };
const NOW_MS = Date.UTC(2026, 11, 24, 15, 0, 0);
const sourceRow = { source: "DS-my-strategy", github_owner: "o", github_repo: "DS-my-strategy", path_prefix: "", source_type: "ds" };

const sqlText = (call: unknown[]) => (call[0] as TemplateStringsArray).join(" ");
const sqlCallsContaining = (fragment: string) => sqlCalls.filter(c => sqlText(c).includes(fragment));

/** GitHub's primary rate limit answer: 403 with no requests left until the reset in 40 minutes. */
function primaryLimit(): Response {
  return new Response("API rate limit exceeded", {
    status: 403,
    headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(NOW_MS / 1000 + 2400) },
  });
}

beforeEach(() => {
  queryQueue = [];
  sqlCalls = [];
  vi.mocked(getInstallationToken).mockReset().mockResolvedValue("ghs_fake_installation_token");
  vi.useFakeTimers({ toFake: ["Date"], now: NOW_MS });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("githubRateLimitWaitSeconds", () => {
  const answer = (status: number, headers: Record<string, string> = {}) => ({ status, headers: new Headers(headers) });

  it("waits until the reset GitHub names when no requests are left", () => {
    expect(githubRateLimitWaitSeconds(answer(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(NOW_MS / 1000 + 2400) }), NOW_MS)).toBe(2400);
  });

  it("follows retry-after of a secondary limit", () => {
    expect(githubRateLimitWaitSeconds(answer(403, { "retry-after": "90" }), NOW_MS)).toBe(90);
  });

  it("waits for the longer of retry-after and the reset when GitHub sends both", () => {
    const reset = String(NOW_MS / 1000 + 2400);
    expect(githubRateLimitWaitSeconds(answer(403, { "retry-after": "0", "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset }), NOW_MS)).toBe(2400);
    expect(githubRateLimitWaitSeconds(answer(403, { "retry-after": "3000", "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset }), NOW_MS)).toBe(3000);
  });

  it("waits a minute on a 429, or when the reset time is missing", () => {
    expect(githubRateLimitWaitSeconds(answer(429), NOW_MS)).toBe(60);
    expect(githubRateLimitWaitSeconds(answer(403, { "x-ratelimit-remaining": "0" }), NOW_MS)).toBe(60);
  });

  it("never asks for more than the 12 hours a queue message can be delayed, nor less than a second", () => {
    expect(githubRateLimitWaitSeconds(answer(429, { "retry-after": "999999" }), NOW_MS)).toBe(43_200);
    expect(githubRateLimitWaitSeconds(answer(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(NOW_MS / 1000 - 5) }), NOW_MS)).toBe(1);
  });

  it("treats a plain 403 and other statuses as no rate limit", () => {
    expect(githubRateLimitWaitSeconds(answer(403, { "x-ratelimit-remaining": "4999" }), NOW_MS)).toBeNull();
    expect(githubRateLimitWaitSeconds(answer(404, { "retry-after": "60" }), NOW_MS)).toBeNull();
    expect(githubRateLimitWaitSeconds({ status: 403 }, NOW_MS)).toBeNull();
  });
});

describe("personalReindexFiles at the rate limit", () => {
  function reindexTwo(deferOnRateLimit: boolean) {
    queryQueue.push([sourceRow], [{ index_generation: 3 }]);
    return personalReindexFiles(ENV, {
      job_id: "job-1", source: "DS-my-strategy", user_id: USER_ID, generation: 3,
      files: [{ path: "a.md", action: "modified" }, { path: "b.md", action: "modified" }],
      defer_on_rate_limit: deferOnRateLimit,
    });
  }

  it("stops the batch and reports the wait, without reading the next file or marking anything failed", async () => {
    const fetchMock = vi.fn().mockResolvedValue(primaryLimit());
    vi.stubGlobal("fetch", fetchMock);
    const result = await reindexTwo(true);
    expect(result.rate_limited).toEqual({ wait_seconds: 2400 });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(result.errors).toEqual([]);
    expect(sqlCallsContaining("'error'")).toHaveLength(0);
    expect(sqlCallsContaining("DELETE FROM")).toHaveLength(0);
  });

  it("keeps what was written before the refusal; the redone batch finds it unchanged", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response("", { status: 200 })) // a.md: blank, indexed without embedding
      .mockResolvedValueOnce(primaryLimit()); // b.md
    vi.stubGlobal("fetch", fetchMock);
    const result = await reindexTwo(true);
    expect(result.rate_limited).toEqual({ wait_seconds: 2400 });
    expect(result.skipped).toBe(1);
    expect(sqlCallsContaining("'indexed'").length).toBeGreaterThan(0);
    expect(sqlCallsContaining("'error'")).toHaveLength(0);
  });

  it("once the batch may no longer wait, records its files as failed and stops asking GitHub after the first refusal", async () => {
    const fetchMock = vi.fn().mockResolvedValue(primaryLimit());
    vi.stubGlobal("fetch", fetchMock);
    const result = await reindexTwo(false);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(result.rate_limited).toBeUndefined();
    expect(result.errors).toEqual([
      "Cannot read a.md from GitHub (github_rate_limited)",
      "Cannot read b.md from GitHub (github_rate_limited)",
    ]);
  });

  it("in a paused job, removes deleted files but records reads as failed without asking GitHub", async () => {
    queryQueue.push([sourceRow], [{ index_generation: 3 }]);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const result = await personalReindexFiles(ENV, {
      job_id: "job-1", source: "DS-my-strategy", user_id: USER_ID, generation: 3,
      files: [{ path: "old.md", action: "removed" }, { path: "b.md", action: "modified" }],
      defer_on_rate_limit: false, github_rate_limited: true,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.deleted).toBe(1);
    expect(result.errors).toEqual(["Cannot read b.md from GitHub (github_rate_limited)"]);
  });

  it("recognises a secondary limit that GitHub reports only in the body of a 403", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("You have exceeded a secondary rate limit.", { status: 403 })));
    const result = await reindexTwo(true);
    expect(result.rate_limited).toEqual({ wait_seconds: 60 });
  });

  it("keeps a real permission refusal a per-file failure", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("Resource not accessible by integration", { status: 403 })));
    const result = await reindexTwo(true);
    expect(result.rate_limited).toBeUndefined();
    expect(result.errors[0]).toBe("Cannot read a.md from GitHub (github_http_403)");
  });

  it("pauses when the token itself is refused at the rate limit", async () => {
    vi.mocked(getInstallationToken).mockImplementation(async (_env, _userId, _owner, _repo, request = fetch) => {
      const resp = await request("https://api.github.com/app/installations/1/access_tokens", { method: "POST" });
      return resp.ok ? "ghs_token" : null;
    });
    const fetchMock = vi.fn().mockResolvedValue(new Response("", { status: 429, headers: { "retry-after": "120" } }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await reindexTwo(true);
    expect(result.rate_limited).toEqual({ wait_seconds: 120 });
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});

describe("handleQueue at the rate limit", () => {
  function message(overrides: Partial<ReindexBatchMessage> = {}) {
    const body: ReindexBatchMessage = {
      job_id: "job-1", user_id: USER_ID, source: "DS-my-strategy",
      files: [{ path: "a.md", action: "modified" }], batch_index: 7, kind: "full", ...overrides,
    };
    return { body, ack: vi.fn(), retry: vi.fn(), attempts: 1 };
  }
  const batchOf = (msg: ReturnType<typeof message>) =>
    ({ messages: [msg], queue: "reindex", ackAll: vi.fn(), retryAll: vi.fn() }) as unknown as MessageBatch<ReindexBatchMessage>;
  const jobRow = (pauseLeft: number | null = null) =>
    [{ status: "running", generation: 3, kind: "full", completed_batch_indexes: [], pause_left_seconds: pauseLeft }];
  const queueWith = (send: ReturnType<typeof vi.fn>) => ({ ...ENV, REINDEX_QUEUE: { send } as unknown as Queue<ReindexBatchMessage> });
  const pauseWrites = () => sqlCallsContaining("GREATEST(last_heartbeat_at, NOW() +");

  beforeEach(() => vi.spyOn(Math, "random").mockReturnValue(0.5));

  it("pauses the job until the reset, then sends the batch again delayed, without counting it", async () => {
    queryQueue.push(jobRow(), [sourceRow], [{ index_generation: 3 }]);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(primaryLimit()));
    const order: string[] = [];
    const send = vi.fn().mockImplementation(async () => { order.push(`send after ${pauseWrites().length} pause write(s)`); });
    const msg = message();

    await handleQueue(batchOf(msg), queueWith(send));

    expect(pauseWrites()).toHaveLength(1);
    expect(pauseWrites()[0]).toContain(2400);
    expect(order).toEqual(["send after 1 pause write(s)"]);
    expect(send.mock.calls[0]).toEqual([{ ...msg.body, rate_limited_since: NOW_MS }, { delaySeconds: 2400 + 150 }]);
    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();
    expect(sqlCallsContaining("array_append")).toHaveLength(0);
    expect(sqlCallsContaining("finished_at")).toHaveLength(0);
  });

  it("sends no delayed copy when the pause cannot be written; the original is retried", async () => {
    queryQueue.push(jobRow(), [sourceRow], [{ index_generation: 3 }], new Error("connection reset"));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(primaryLimit()));
    const send = vi.fn();
    const msg = message();

    await handleQueue(batchOf(msg), queueWith(send));

    expect(send).not.toHaveBeenCalled();
    expect(msg.retry).toHaveBeenCalledOnce();
    expect(msg.ack).not.toHaveBeenCalled();
  });

  it("waits for a pause another batch set, without asking GitHub", async () => {
    queryQueue.push(jobRow(1800));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const send = vi.fn().mockResolvedValue(undefined);
    const msg = message({ rate_limited_since: NOW_MS - 60_000 });

    await handleQueue(batchOf(msg), queueWith(send));

    expect(fetchMock).not.toHaveBeenCalled();
    expect(pauseWrites()).toHaveLength(0);
    expect(send.mock.calls[0]).toEqual([msg.body, { delaySeconds: 1800 + 150 }]);
    expect(msg.ack).toHaveBeenCalledOnce();
  });

  it("after a day of waiting counts the batch's files as failed, still without asking GitHub while the job is paused", async () => {
    queryQueue.push(
      jobRow(1800), [sourceRow], [{ index_generation: 3 }],
      [{ fence: 1 }], [{ job_fence: 1 }], [], [{ completed_batches: 1, expected_batches: 9, errors: ["x"] }],
    );
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const send = vi.fn();
    const msg = message({ rate_limited_since: NOW_MS - MAX_RATE_LIMIT_PAUSE_MS });

    await handleQueue(batchOf(msg), queueWith(send));

    expect(fetchMock).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(sqlCallsContaining("array_append")[0]).toContain(JSON.stringify(["Cannot read a.md from GitHub (github_rate_limited)"]));
    expect(msg.ack).toHaveBeenCalledOnce();
  });

  it("a completing batch never pulls the job's pause back to now", async () => {
    queryQueue.push(jobRow(), [sourceRow], [{ index_generation: 3 }], [{ completed_batches: 1, expected_batches: 9, errors: [] }]);
    await handleQueue(batchOf(message({ files: [] })), ENV);
    const claim = sqlCallsContaining("array_append")[0];
    expect(sqlText(claim)).toContain("last_heartbeat_at = GREATEST(last_heartbeat_at, NOW(), to_timestamp(");
    expect(claim.slice(1)).toContain(0); // no reserve: the epoch start, so the wake time is only kept, not moved
  });
});

describe("startReindexJob at the rate limit", () => {
  it("says when a new rebuild can start if the repository listing is refused", async () => {
    queryQueue.push([], [], [{ id: "job-enumeration", generation: 3 }], [sourceRow]);
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ default_branch: "main" }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ commit: { sha: "a".repeat(40) } }), { status: 200 }))
      .mockResolvedValueOnce(primaryLimit()));
    const result = await startReindexJob({ ...ENV, REINDEX_QUEUE: { sendBatch: vi.fn() } as unknown as Queue<ReindexBatchMessage> }, USER_ID, "DS-my-strategy");
    expect(result.status).toBe("failed");
    expect(result.message).toContain("GitHub rate limit reached, start the rebuild again after 2026-12-24T15:40:00.000Z");
  });

  it("recognises a secondary limit named only in the body of a refused listing", async () => {
    queryQueue.push([], [], [{ id: "job-enumeration", generation: 3 }], [sourceRow]);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response("You have exceeded a secondary rate limit.", { status: 403 })));
    const result = await startReindexJob({ ...ENV, REINDEX_QUEUE: { sendBatch: vi.fn() } as unknown as Queue<ReindexBatchMessage> }, USER_ID, "DS-my-strategy");
    expect(result.message).toContain("GitHub rate limit reached, start the rebuild again after 2026-12-24T15:01:00.000Z");
  });
});

describe("getReindexJobStatus while paused", () => {
  it("tells the owner when a paused job resumes", async () => {
    queryQueue.push([{
      id: "job-1", source: "DS-my-strategy", status: "running", processed: 1, skipped: 5000, deleted: 0, total: 7568,
      errors: [], started_at: new Date("2026-12-24T15:00:00Z"), finished_at: null, paused_until: new Date("2026-12-24T15:42:30Z"),
    }], [], [{ n: 0 }], []);
    const status = await getReindexJobStatus(ENV, USER_ID, "job-1");
    expect(status?.paused_until).toBe("2026-12-24T15:42:30.000Z");
    expect(sqlText(sqlCalls[0])).toContain("WHEN status = 'running' AND last_heartbeat_at > NOW() THEN last_heartbeat_at");
  });
});
