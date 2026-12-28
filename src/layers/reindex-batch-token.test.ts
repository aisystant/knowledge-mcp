// One installation token per batch, and a reserve of the installation's hourly limit left to the
// owner (WP-589 F31). On 25.12.2026 a full rebuild of a 54 183-file repository asked GitHub for a
// new token before every file and lost 8 reads to refused tokens, and it spent the installation's
// limit to zero, so the owner's own guide could not be read or written for an hour.
// Same mocked neon()/fetch harness as reindex-rate-limit.test.ts.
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
  return { ...actual, getInstallationToken: vi.fn() };
});

vi.mock("./team-github.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./team-github.js")>();
  return { ...actual, repositoryToken: vi.fn(actual.repositoryToken), activeTeamBinding: vi.fn() };
});

import {
  githubReserveResetAt,
  personalReindexFiles,
  handleQueue,
  GITHUB_RATE_LIMIT_RESERVE,
  type ReindexEnv,
  type ReindexBatchMessage,
} from "./reindex.js";
import { getInstallationToken } from "./personal.js";
import { ReadFailure } from "../read-failure.js";
import { activeTeamBinding, repositoryToken, type TeamBinding } from "./team-github.js";

const USER_ID = "11111111-1111-1111-1111-111111111111";
const ENV: ReindexEnv = { DATABASE_URL: "postgres://fake", OPENROUTER_API_KEY: "k", GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: "fake" };
const NOW_MS = Date.UTC(2026, 11, 25, 15, 0, 0);
const personalRow = { source: "DS-my-strategy", github_owner: "o", github_repo: "DS-my-strategy", path_prefix: "", source_type: "ds" };
const files = (...paths: string[]) => paths.map(path => ({ path, action: "modified" as const }));

const sqlText = (call: unknown[]) => (call[0] as TemplateStringsArray).join(" ");

/** A blank file: indexed without an embedding request, so every fetch below is a GitHub read. */
const blank = (headers: Record<string, string> = {}) => new Response("", { status: 200, headers });
const resetIn = (seconds: number) => String(NOW_MS / 1000 + seconds);
const resetAt = (seconds: number) => NOW_MS / 1000 + seconds;

beforeEach(() => {
  queryQueue = [];
  sqlCalls = [];
  vi.mocked(getInstallationToken).mockReset().mockResolvedValue("ghs_batch_token");
  vi.mocked(repositoryToken).mockClear();
  vi.useFakeTimers({ toFake: ["Date"], now: NOW_MS });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("githubReserveResetAt", () => {
  const headers = (h: Record<string, string>) => new Headers(h);

  it("names the reset time once no more requests are left than the reserve", () => {
    expect(githubReserveResetAt(headers({ "x-ratelimit-remaining": String(GITHUB_RATE_LIMIT_RESERVE), "x-ratelimit-reset": resetIn(1800) }), NOW_MS)).toBe(resetAt(1800));
    expect(githubReserveResetAt(headers({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": resetIn(60) }), NOW_MS)).toBe(resetAt(60));
  });

  it("keeps the time within what a queue message can wait, and at least a second ahead", () => {
    expect(githubReserveResetAt(headers({ "x-ratelimit-remaining": "1", "x-ratelimit-reset": resetIn(999_999) }), NOW_MS)).toBe(resetAt(43_200));
    expect(githubReserveResetAt(headers({ "x-ratelimit-remaining": "1", "x-ratelimit-reset": resetIn(-30) }), NOW_MS)).toBe(resetAt(1));
  });

  it("does not wait above the reserve", () => {
    expect(githubReserveResetAt(headers({ "x-ratelimit-remaining": String(GITHUB_RATE_LIMIT_RESERVE + 1), "x-ratelimit-reset": resetIn(1800) }), NOW_MS)).toBeNull();
    expect(githubReserveResetAt(headers({ "x-ratelimit-remaining": "4999", "x-ratelimit-reset": resetIn(1800) }), NOW_MS)).toBeNull();
  });

  it("does not wait when GitHub names no count or no reset", () => {
    expect(githubReserveResetAt(headers({}), NOW_MS)).toBeNull();
    expect(githubReserveResetAt(headers({ "x-ratelimit-reset": resetIn(1800) }), NOW_MS)).toBeNull();
    expect(githubReserveResetAt(headers({ "x-ratelimit-remaining": "10" }), NOW_MS)).toBeNull();
    expect(githubReserveResetAt(undefined, NOW_MS)).toBeNull();
  });
});

describe("personalReindexFiles token per batch", () => {
  function reindex(row: typeof personalRow, paths: string[]) {
    queryQueue.push([row], [{ index_generation: 3 }]);
    return personalReindexFiles(ENV, { job_id: "job-1", source: row.source, user_id: USER_ID, generation: 3, files: files(...paths) });
  }

  it("asks for the personal source's token once and reads every file of the batch with it", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => blank());
    vi.stubGlobal("fetch", fetchMock);

    const result = await reindex(personalRow, ["a.md", "b.md", "c.md"]);

    expect(result.errors).toEqual([]);
    expect(result.skipped).toBe(3);
    expect(getInstallationToken).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (const [, init] of fetchMock.mock.calls) {
      expect((init as RequestInit).headers).toMatchObject({ Authorization: "Bearer ghs_batch_token" });
    }
  });

  it("does not keep a refused token: the next file asks again", async () => {
    vi.mocked(getInstallationToken).mockResolvedValueOnce(null).mockResolvedValue("ghs_batch_token");
    const fetchMock = vi.fn().mockImplementation(async () => blank());
    vi.stubGlobal("fetch", fetchMock);

    const result = await reindex(personalRow, ["a.md", "b.md", "c.md"]);

    expect(result.errors).toEqual(["Cannot read a.md from GitHub (github_access_unavailable)"]);
    expect(result.skipped).toBe(2);
    expect(getInstallationToken).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("records a GitHub access refusal as a tagged file error without reading the file (WP-560)", async () => {
    vi.mocked(getInstallationToken).mockRejectedValue(new ReadFailure("github_repository_not_granted", "github_token", 422));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const result = await reindex(personalRow, ["a.md"]);

    expect(result.errors).toEqual([expect.stringMatching(/^a\.md: .*\[dependency:github_token:github_repository_not_granted\]$/)]);
    expect(result.skipped).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps a fresh broker lease per file for a team source and releases each one", async () => {
    // The user context lists a team source only while its binding is active.
    vi.mocked(activeTeamBinding).mockResolvedValue({ repositoryId: 77 } as TeamBinding);
    const release = vi.fn().mockResolvedValue(undefined);
    vi.mocked(repositoryToken).mockImplementation(async () => ({ token: "team_token", repositoryId: 77, release }));
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => blank()));
    const teamRow = { source: "Org/notes", github_owner: "Org", github_repo: "notes", path_prefix: "", source_type: "ds" };

    const result = await reindex(teamRow, ["a.md", "b.md", "c.md"]);

    expect(result.errors).toEqual([]);
    expect(repositoryToken).toHaveBeenCalledTimes(3);
    expect(release).toHaveBeenCalledTimes(3);
  });
});

describe("reserve of the installation's limit", () => {
  it("reads the whole batch and reports the latest reset among answers below the reserve", async () => {
    queryQueue.push([personalRow], [{ index_generation: 3 }]);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(blank({ "x-ratelimit-remaining": "900", "x-ratelimit-reset": resetIn(1700) }))
      .mockResolvedValueOnce(blank({ "x-ratelimit-remaining": "499", "x-ratelimit-reset": resetIn(1800) }))
      .mockResolvedValueOnce(blank({ "x-ratelimit-remaining": "498", "x-ratelimit-reset": resetIn(1700) }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await personalReindexFiles(ENV, {
      job_id: "job-1", source: "DS-my-strategy", user_id: USER_ID, generation: 3, files: files("a.md", "b.md", "c.md"),
    });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(result.skipped).toBe(3);
    expect(result.rate_limited).toBeUndefined();
    expect(result.reserve_until).toBe(resetAt(1800));
  });

  it("leaves the result without a reset while the installation is above the reserve", async () => {
    queryQueue.push([personalRow], [{ index_generation: 3 }]);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(blank({ "x-ratelimit-remaining": "4000", "x-ratelimit-reset": resetIn(1800) })));
    const result = await personalReindexFiles(ENV, {
      job_id: "job-1", source: "DS-my-strategy", user_id: USER_ID, generation: 3, files: files("a.md"),
    });
    expect(result.reserve_until).toBeUndefined();
  });

  it("counts the batch and pauses the job until GitHub's reset in the same statement, however long the batch took", async () => {
    queryQueue.push(
      [{ status: "running", generation: 3, kind: "full", completed_batch_indexes: [], pause_left_seconds: null }],
      [personalRow], [{ index_generation: 3 }],
    );
    // a.md: blank file → fence, job fence, delete, status success; then the claim.
    queryQueue.push([{ fence: 1 }], [{ job_fence: 1 }], [], [], [{ completed_batches: 1, expected_batches: 9, errors: [] }]);
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => {
      const answer = blank({ "x-ratelimit-remaining": "120", "x-ratelimit-reset": resetIn(1800) });
      vi.setSystemTime(NOW_MS + 300_000); // indexing the rest of the batch takes five minutes
      return answer;
    }));
    const send = vi.fn();
    const body: ReindexBatchMessage = {
      job_id: "job-1", user_id: USER_ID, source: "DS-my-strategy", files: files("a.md"), batch_index: 4, kind: "full",
    };
    const msg = { body, ack: vi.fn(), retry: vi.fn(), attempts: 1 };

    await handleQueue(
      { messages: [msg], queue: "reindex", ackAll: vi.fn(), retryAll: vi.fn() } as unknown as MessageBatch<ReindexBatchMessage>,
      { ...ENV, REINDEX_QUEUE: { send } as unknown as Queue<ReindexBatchMessage> },
    );

    const claim = sqlCalls.find(c => sqlText(c).includes("array_append"));
    expect(claim).toBeDefined();
    expect(sqlText(claim!)).toContain("last_heartbeat_at = GREATEST(last_heartbeat_at, NOW(), to_timestamp(");
    expect(claim!.slice(1)).toContain(resetAt(1800));
    expect(send).not.toHaveBeenCalled();
    expect(msg.ack).toHaveBeenCalledOnce();
  });
});
