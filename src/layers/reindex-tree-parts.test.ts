// A repository too large for one recursive GitHub tree answer is listed part by part instead of
// failing (WP-589 F31: MC-sessions, about 30 000 notes, could not be rebuilt at all).
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

let queryQueue: unknown[][] = [];

vi.mock("@neondatabase/serverless", () => ({
  neon: vi.fn(() => {
    const sql = ((..._args: unknown[]) => Promise.resolve(queryQueue.shift() ?? [])) as unknown as {
      (...args: unknown[]): Promise<unknown[]>;
      unsafe: (v: string) => string;
      transaction: (queries: Promise<unknown>[]) => Promise<unknown[]>;
    };
    sql.unsafe = (v: string) => v;
    sql.transaction = (queries: Promise<unknown>[]) => Promise.all(queries);
    return sql;
  }),
}));

vi.mock("./personal.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./personal.js")>();
  return { ...actual, getInstallationToken: vi.fn().mockResolvedValue("ghs_fake_installation_token") };
});

import { listTreeEntries, startReindexJob, MAX_TREE_REQUESTS, type ReindexEnv, type ReindexBatchMessage } from "./reindex.js";

type Entry = { path: string; mode: string; type: "blob" | "tree" | "commit"; sha: string };
const blob = (path: string): Entry => ({ path, mode: "100644", type: "blob", sha: `b-${path}` });
const dir = (path: string, sha: string): Entry => ({ path, mode: "040000", type: "tree", sha });

/** A fake GitHub: answers per (sha, recursive) and records every request. */
function fakeGitHub(answers: Record<string, { tree: Entry[]; truncated: boolean }>) {
  const requests: string[] = [];
  const readTree = async (sha: string, recursive: boolean) => {
    const key = `${sha}${recursive ? " recursive" : ""}`;
    requests.push(key);
    const answer = answers[key];
    if (!answer) throw new Error(`unexpected request ${key}`);
    return answer;
  };
  return { readTree, requests };
}

const paths = (entries: Entry[]) => entries.map(e => `${e.type}:${e.path}`).sort();

describe("listTreeEntries", () => {
  it("makes one request when the recursive answer is complete", async () => {
    const github = fakeGitHub({ "root recursive": { tree: [blob("a.md"), dir("d", "d1"), blob("d/b.md")], truncated: false } });
    const entries = await listTreeEntries(github.readTree, "root", { requestsLeft: 10 });
    expect(github.requests).toEqual(["root recursive"]);
    expect(paths(entries)).toEqual(["blob:a.md", "blob:d/b.md", "tree:d"]);
  });

  it("lists a truncated tree level by level, going deeper where a part is still too large", async () => {
    const github = fakeGitHub({
      "root recursive": { tree: [blob("a.md")], truncated: true },
      "root": { tree: [blob("a.md"), dir("2026-11", "m11"), dir("2026-12", "m12")], truncated: false },
      "m11 recursive": { tree: [dir("30", "d30"), blob("30/x.md")], truncated: false },
      "m12 recursive": { tree: [], truncated: true },
      "m12": { tree: [dir("24", "d24"), blob("index.md")], truncated: false },
      "d24 recursive": { tree: [blob("y.md"), blob("meta.yaml")], truncated: false },
    });
    const entries = await listTreeEntries(github.readTree, "root", { requestsLeft: 10 });
    expect(paths(entries)).toEqual([
      "blob:2026-11/30/x.md", "blob:2026-12/24/meta.yaml", "blob:2026-12/24/y.md", "blob:2026-12/index.md", "blob:a.md",
      "tree:2026-11", "tree:2026-11/30", "tree:2026-12", "tree:2026-12/24",
    ]);
    expect(github.requests).toHaveLength(6);
  });

  it("fails when one directory alone is too large for one answer", async () => {
    const github = fakeGitHub({
      "root recursive": { tree: [], truncated: true },
      "root": { tree: [], truncated: true },
    });
    await expect(listTreeEntries(github.readTree, "root", { requestsLeft: 10 }))
      .rejects.toThrow('GitHub directory "/" is too large to list completely');
  });

  it("fails instead of returning a partial list when the request budget runs out", async () => {
    const github = fakeGitHub({
      "root recursive": { tree: [], truncated: true },
      "root": { tree: [dir("a", "ta"), dir("b", "tb")], truncated: false },
      "ta recursive": { tree: [blob("1.md")], truncated: false },
      "tb recursive": { tree: [blob("2.md")], truncated: false },
    });
    await expect(listTreeEntries(github.readTree, "root", { requestsLeft: 3 }))
      .rejects.toThrow(`needs more than ${MAX_TREE_REQUESTS} requests`);
  });
});

describe("listTreeEntries under load", () => {
  /** Root truncated, 10 truncated folders, each with 10 small folders: 2 + 20 + 100 requests. */
  function wideTree() {
    const answers: Record<string, { tree: Entry[]; truncated: boolean }> = {
      "root recursive": { tree: [], truncated: true },
      "root": { tree: Array.from({ length: 10 }, (_, i) => dir(`m${i}`, `m${i}`)), truncated: false },
    };
    for (let i = 0; i < 10; i++) {
      answers[`m${i} recursive`] = { tree: [], truncated: true };
      answers[`m${i}`] = { tree: Array.from({ length: 10 }, (_, j) => dir(`d${j}`, `m${i}d${j}`)), truncated: false };
      for (let j = 0; j < 10; j++) answers[`m${i}d${j} recursive`] = { tree: [blob("note.md")], truncated: false };
    }
    return answers;
  }

  it("never runs more than six requests at once over the whole walk", async () => {
    const answers = wideTree();
    let active = 0;
    let peak = 0;
    const readTree = async (sha: string, recursive: boolean) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 1));
      active--;
      return answers[`${sha}${recursive ? " recursive" : ""}`];
    };
    const entries = await listTreeEntries(readTree, "root", { requestsLeft: 500 });
    expect(entries.filter(e => e.type === "blob")).toHaveLength(100);
    expect(peak).toBe(6);
  });

  it("stops every branch at the first failure", async () => {
    const answers = wideTree();
    let requests = 0;
    const readTree = async (sha: string, recursive: boolean) => {
      requests++;
      await new Promise(resolve => setTimeout(resolve, 1));
      if (sha === "m0d0") throw new Error("GitHub tree request failed (502)");
      return answers[`${sha}${recursive ? " recursive" : ""}`];
    };
    await expect(listTreeEntries(readTree, "root", { requestsLeft: 500 })).rejects.toThrow("502");
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(requests).toBeLessThanOrEqual(22 + 6);
  });
});

describe("startReindexJob on a repository too large for one tree answer", () => {
  const ENV: ReindexEnv = { DATABASE_URL: "postgres://fake", OPENROUTER_API_KEY: "k", GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: "fake" };
  const sourceRow = { source: "MC-sessions", github_owner: "o", github_repo: "MC-sessions", path_prefix: "", source_type: "ds" };
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

  beforeEach(() => { queryQueue = []; });
  afterEach(() => vi.unstubAllGlobals());

  it("queues every Markdown file found part by part", async () => {
    queryQueue.push([], [], [{ id: "job-parts", generation: 3 }], [sourceRow]);
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/repos/o/MC-sessions")) return json({ default_branch: "main" });
      if (url.includes("/branches/")) return json({ commit: { sha: "c".repeat(40) } });
      if (url.endsWith(`/git/trees/${"c".repeat(40)}?recursive=1`)) return json({ tree: [], truncated: true });
      if (url.endsWith(`/git/trees/${"c".repeat(40)}`)) return json({ tree: [blob("README.md"), dir("2026-12", "m12")], truncated: false });
      if (url.endsWith("/git/trees/m12?recursive=1")) return json({ tree: [dir("24", "d24"), blob("24/report.md"), blob("24/meta.yaml")], truncated: false });
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const sendBatch = vi.fn().mockResolvedValue(undefined);

    const result = await startReindexJob({ ...ENV, REINDEX_QUEUE: { sendBatch } as unknown as Queue<ReindexBatchMessage> }, "11111111-1111-1111-1111-111111111111", "MC-sessions");

    expect(result.status).toBe("running");
    const queued = sendBatch.mock.calls.flatMap(([batch]) => (batch as { body: ReindexBatchMessage }[]).flatMap(m => m.body.files.map(f => f.path)));
    expect(queued.sort()).toEqual(["2026-12/24/report.md", "README.md"]);
  });
});
