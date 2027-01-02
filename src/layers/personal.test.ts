// Tests for the private-mode personal-corpus data layer (WP-410 срез-2b).
// Ported logic (search/get_document/list_sources/memory_search/connect_source/delete) is
// exercised against a mocked neon() tag function — no live Neon connection.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHash, generateKeyPairSync } from "node:crypto";

let queryQueue: Array<unknown[] | Error | Promise<unknown[]>> = [];
let sqlCalls: unknown[][] = [];

function nextSqlResult(): unknown[] | Promise<unknown[]> {
  const next = queryQueue.shift();
  if (next instanceof Error) throw next;
  return next ?? [];
}

// The search list statements of every connect (WP-589 F31) are left out of the connect tests'
// statement searches, so "no purge" and "no identity overwrite" keep meaning the source's
// documents and row.
const isSearchListStatement = (text: string) =>
  text.includes("AS listing") || text.includes("AS legacy") || text.includes("state = 'legacy_pending'");

function makeMockSql() {
  const sql = ((...args: unknown[]) => {
    sqlCalls.push(args);
    return Promise.resolve(nextSqlResult());
  }) as unknown as {
    (..._args: unknown[]): Promise<unknown[]>;
    unsafe: (v: string) => string;
    transaction: (queries: Promise<unknown>[]) => Promise<unknown[]>;
  };
  sql.unsafe = (v: string) => v;
  // Queries in the array already fired (and consumed their queryQueue entries) when the
  // array literal was built — awaiting them together is close enough for a unit test.
  sql.transaction = (queries: Promise<unknown>[]) => Promise.all(queries);
  return sql;
}

vi.mock("@neondatabase/serverless", () => ({
  neon: vi.fn(() => makeMockSql()),
}));

import { ReadFailure } from "../read-failure.js";
import {
  detectPersonalQueryType,
  canonicalContentsPath,
  encodeGitHubContentsPath,
  EXISTENCE_CHECK_NEXT_ACTION,
  getManagedKnowledgeIndexPostEvidence,
  githubBlobUrl,
  githubBranchApiUrl,
  githubCommitsApiUrl,
  githubContentsApiUrl,
  normalizeRepositoryPath,
  POST_SCAFFOLD_NEXT_ACTION,
  resolveSourcePath,
  allocatePostNumber,
  createPersonalPost,
  ALLOCATOR_LOG_PATH,
  connectSource,
  resolveUserContext,
  deleteFromGitHub,
  writeToGitHub,
  getInstallationToken,
  personalListSources,
  personalListDocuments,
  personalListPath,
  personalGetDocument,
  personalSearchDocuments,
  personalMemorySearch,
  personalGetEmbedding,
  personalGetDocumentLive,
  personalGetDocumentWithSha,
  personalGetDocumentHistory,
  disconnectSource,
  purgeSource,
  listOwnedSourceNames,
  INDEXING_ASYNC_NOTICE,
  joinAppendedContent,
  appendToGitHub,
  strReplaceInGitHub,
  type UserContext,
  type PersonalEnv,
} from "./personal.js";
import { normalizePath as normalizeScopePath } from "../scope.js";
import { ClosedToPlatformError } from "./platform-closed.js";
import { POST_CONVENTION_PATH } from "../post-scaffold.js";
import { POST_CONVENTION_FIXTURE } from "../post-scaffold.test-fixture.js";

beforeEach(() => {
  queryQueue = [];
  sqlCalls = [];
});

const ENV: PersonalEnv = { DATABASE_URL: "postgres://fake" };

function ctx(overrides: Partial<UserContext> = {}): UserContext {
  return {
    userId: "11111111-1111-1111-1111-111111111111",
    sources: [{ source: "DS-my-strategy", githubOwner: "TserenTserenov", githubRepo: "DS-my-strategy", pathPrefix: "", sourceType: "ds" }],
    sourceNames: ["DS-my-strategy"],
    ...overrides,
  };
}

// getInstallationToken really parses+imports this key (crypto.subtle) before any
// fetch happens, so it must be a structurally valid PKCS#8 RSA key — a throwaway
// one generated fresh per test run, never used to sign anything real.
const { privateKey: TEST_PRIVATE_KEY_PEM } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const ENV_WITH_APP: PersonalEnv = { ...ENV, GITHUB_APP_ID: "app-1", GITHUB_APP_PRIVATE_KEY: TEST_PRIVATE_KEY_PEM };

function responseJson(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("team repository write diagnostics", () => {
  const source = "MimEcoSys/editorial-lpf";
  const teamContext = ctx({
    sources: [{ source, githubOwner: "MimEcoSys", githubRepo: "editorial-lpf", pathPrefix: "", sourceType: "ds" }],
    sourceNames: [source],
  });
  const env: PersonalEnv = {
    ...ENV, GITHUB_TEAM_REPOS_ENABLED: true,
    GITHUB_INTEGRATION_URL: "https://broker.example", GITHUB_BROKER_SHARED_SECRET: "test-secret",
  };

  it.each([
    ["github_repository_permission_denied", "github_write_denied"],
    ["reauthorization_or_access_required", undefined],
  ])("reports broker reason %s without attempting a GitHub write", async (brokerError, expectedReason) => {
    queryQueue.push([], [{ repository_id: 42, installation_id: 7,
      github_owner: "MimEcoSys", github_repo: "editorial-lpf", generation: 1 }]);
    const request = vi.fn(async (_input: RequestInfo | URL) => responseJson({ error: brokerError }, 403));
    vi.stubGlobal("fetch", request);
    try {
      const result = await writeToGitHub(env, teamContext, source, "README.md", "new text", "test");
      expect(result.success).toBe(false);
      expect(result.reason).toBe(expectedReason);
      if (expectedReason) {
        expect(result.error).toContain("право записи");
        expect(result.error).not.toContain("Переподключите GitHub");
      } else {
        expect(result.error).toContain("Переподключите GitHub");
      }
      expect(request).toHaveBeenCalledOnce();
      expect(String(request.mock.calls[0][0])).toContain("/internal/github-user-token/issue");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

/** getInstallationToken() looks up installation_id from knowledge.github_installations
 * (one queryQueue row, pushed here as a side effect since every call site spreads this
 * helper right before its queuedFetch setup) and then issues exactly one HTTP call
 * (POST .../access_tokens) before any Contents API call. */
function installationTokenResponses(): Response[] {
  queryQueue.push([{ installation_id: 42, github_username: "TserenTserenov" }]);
  return [
    responseJson({ token: "installation-token" }), // POST /access_tokens
  ];
}

function queuedFetch(items: Response[]) {
  const calls: { url: string; method: string; body?: string; headers: Headers }[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method ?? "GET", ...(typeof init?.body === "string" ? { body: init.body } : {}), headers: new Headers(init?.headers) });
    const item = items.shift();
    if (!item) throw new Error("unexpected fetch call: " + String(input));
    return item;
  });
  vi.stubGlobal("fetch", fetchMock);
  return calls;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const knowledgeIndexTarget = {
  source: "knowledge-index-alias",
  githubOwner: "TserenTserenov",
  githubRepo: "DS-Knowledge-Index-Tseren",
  pathPrefix: "",
  sourceType: "content",
};

function githubDependencies(responses: Array<Partial<Response> & { ok: boolean }>) {
  const request = vi.fn();
  for (const response of responses) request.mockResolvedValueOnce(response);
  return {
    request,
    dependencies: {
      getInstallationToken: vi.fn().mockResolvedValue("ghs_test_token"),
      fetch: request as unknown as typeof globalThis.fetch,
    },
  };
}

describe("encodeGitHubContentsPath", () => {
  it("percent-encodes Cyrillic in each segment while preserving separators", () => {
    expect(encodeGitHubContentsPath("docs/2026/05-август/файл.md")).toBe(
      "docs/2026/05-%D0%B0%D0%B2%D0%B3%D1%83%D1%81%D1%82/%D1%84%D0%B0%D0%B9%D0%BB.md",
    );
  });

  it("encodes spaces and URL control characters without escaping slashes", () => {
    expect(encodeGitHubContentsPath("docs/a b/#tag?/100%.md")).toBe(
      "docs/a%20b/%23tag%3F/100%25.md",
    );
  });
});

describe("normalizeRepositoryPath", () => {
  it("normalizes slash and dot segments while preserving Unicode code points", () => {
    const decomposedPath = "./docs//2026/draft/../cafe\u0301.md";
    expect(normalizeRepositoryPath(decomposedPath)).toBe("docs/2026/cafe\u0301.md");
    expect(githubContentsApiUrl("owner", "repo", decomposedPath)).toBe(
      "https://api.github.com/repos/owner/repo/contents/docs/2026/cafe%CC%81.md",
    );
  });

  it("rejects root escape, absolute paths, NUL, and every literal backslash", () => {
    expect(() => normalizeRepositoryPath("../../docs/2026/post.md")).toThrow("must not escape");
    expect(() => normalizeRepositoryPath("/docs/post.md")).toThrow("must be relative");
    expect(() => normalizeRepositoryPath("a\\b.md")).toThrow("must be relative");
    expect(() => normalizeRepositoryPath("\\a.md")).toThrow("must be relative");
    expect(() => normalizeRepositoryPath("a\0b.md")).toThrow("NUL");
  });

  it("resolves prefixes with and without a trailing slash identically", () => {
    expect(resolveSourcePath("vault", "notes/a.md")).toEqual({
      normalizedPrefix: "vault",
      relativePath: "notes/a.md",
      fullPath: "vault/notes/a.md",
    });
    expect(resolveSourcePath("vault/", "notes/a.md")).toEqual(resolveSourcePath("vault", "notes/a.md"));
  });

  it("encodes a slash-bearing browser ref as one segment", () => {
    expect(githubBlobUrl("owner", "repo", "notes/a.md", "feature/a")).toBe(
      "https://github.com/owner/repo/blob/feature%2Fa/notes/a.md",
    );
    expect(githubBranchApiUrl("owner", "repo", "feature/a")).toBe(
      "https://api.github.com/repos/owner/repo/branches/feature%2Fa",
    );
  });
});

describe("Knowledge Index publication creation guard", () => {
  const postPath = "docs/2026/05-август/40-08-2026-08-27-topic/40-08-1-club-2026-08-27.md";
  const postContent = "---\ntype: post\ntitle: Topic\n---\n# Topic";
  const weekReviewContent = "---\ntype: week_review\n---\n# Week review";
  const targetContext = ctx({ sources: [knowledgeIndexTarget], sourceNames: [knowledgeIndexTarget.source] });

  it("detects noncanonical type:post frontmatter", () => {
    expect(getManagedKnowledgeIndexPostEvidence(
      knowledgeIndexTarget,
      "docs/2026/drafts/noncanonical.md",
      postContent,
    )).toBe("frontmatter_type_post");
  });

  it.each([
    "40-08-1-club-2026-08-27.md",
    "40-08-8-dzen-2026-08-27.md",
    "072-7-habr-2026-03-19.md",
  ])("detects channel filename %s without frontmatter", filename => {
    expect(getManagedKnowledgeIndexPostEvidence(
      knowledgeIndexTarget,
      `docs/2026/month/topic/${filename}`,
      "# body",
    )).toBe("channel_filename");
  });

  it("allows ordinary Markdown, non-post week review, docs2, and another resolved repository", () => {
    const otherTarget = { githubOwner: "TserenTserenov", githubRepo: "DS-my-strategy" };
    expect(getManagedKnowledgeIndexPostEvidence(knowledgeIndexTarget, "docs/2026/notes.md", "# note")).toBeNull();
    expect(getManagedKnowledgeIndexPostEvidence(
      knowledgeIndexTarget,
      "docs/2026/2026-08-24-week-review-w34.md",
      weekReviewContent,
    )).toBeNull();
    expect(getManagedKnowledgeIndexPostEvidence(knowledgeIndexTarget, "docs2/2026/post.md", postContent)).toBeNull();
    expect(getManagedKnowledgeIndexPostEvidence(otherTarget, postPath, postContent)).toBeNull();
  });

  it("does not treat an incidental week-review substring as a service-file bypass", () => {
    expect(getManagedKnowledgeIndexPostEvidence(
      knowledgeIndexTarget,
      "docs/2026/drafts/topic-week-review-bypass.md",
      postContent,
    )).toBe("frontmatter_type_post");
  });

  it("does not let a service-style filename override explicit type: post", async () => {
    const servicePath = "docs/2026/2026-08-24-week-review-w34.md";
    expect(getManagedKnowledgeIndexPostEvidence(
      knowledgeIndexTarget,
      servicePath,
      postContent,
    )).toBe("frontmatter_type_post");

    const { request, dependencies } = githubDependencies([{ ok: false, status: 404 }]);
    const result = await writeToGitHub(
      ENV, targetContext, knowledgeIndexTarget.source, servicePath, postContent, "create", dependencies,
    );

    expect(result).toMatchObject({ success: false, reason: "post_scaffold_required" });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).not.toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ method: "PUT" }),
    );
  });

  it("returns a structured scaffold instruction on 404 without issuing PUT", async () => {
    const { request, dependencies } = githubDependencies([{ ok: false, status: 404 }]);
    const expectedUrl = "https://api.github.com/repos/TserenTserenov/DS-Knowledge-Index-Tseren/contents/" +
      "docs/2026/05-%D0%B0%D0%B2%D0%B3%D1%83%D1%81%D1%82/40-08-2026-08-27-topic/40-08-1-club-2026-08-27.md";

    const result = await writeToGitHub(
      ENV,
      targetContext,
      knowledgeIndexTarget.source,
      postPath,
      postContent,
      "create post",
      dependencies,
    );

    expect(result).toMatchObject({
      success: false,
      reason: "post_scaffold_required",
      evidence: "frontmatter_type_post",
      next_action: POST_SCAFFOLD_NEXT_ACTION,
    });
    expect(result.next_action).toContain("scripts/new-post.py");
    expect(result.next_action).toContain("ASCII/manual fallback");
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(
      expectedUrl,
      expect.not.objectContaining({ method: "PUT" }),
    );
  });

  it.each([
    ["401", { ok: false, status: 401 }],
    ["403", { ok: false, status: 403 }],
    ["5xx", { ok: false, status: 503 }],
    ["invalid JSON", { ok: true, status: 200, json: async () => { throw new SyntaxError("bad json"); } }],
    ["invalid blob SHA", { ok: true, status: 200, json: async () => ({ sha: "not-a-sha", content: "", encoding: "base64" }) }],
  ])("fails closed with existence_check_unavailable on %s", async (_case, response) => {
    const { request, dependencies } = githubDependencies([response]);
    const result = await writeToGitHub(
      ENV, targetContext, knowledgeIndexTarget.source, postPath, postContent, "write", dependencies,
    );

    expect(result).toMatchObject({
      success: false,
      reason: "existence_check_unavailable",
      next_action: EXISTENCE_CHECK_NEXT_ACTION,
    });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("fails closed on a network error", async () => {
    const request = vi.fn().mockRejectedValue(new Error("network down"));
    const result = await writeToGitHub(
      ENV, targetContext, knowledgeIndexTarget.source, postPath, postContent, "write",
      { getInstallationToken: vi.fn().mockResolvedValue("ghs_test_token"), fetch: request as unknown as typeof globalThis.fetch },
    );

    expect(result).toMatchObject({ success: false, reason: "existence_check_unavailable" });
    expect(request).toHaveBeenCalledTimes(1);
  });

  // Policy B (WP-7 F-WriteToGitHubParity, 04.09) — supersedes the 03.09 policy A
  // pin ("fails closed for an ordinary write when target existence is
  // unavailable"): an inconclusive existence check now blocks only a
  // managed-post candidate; an ordinary file proceeds as if missing, and
  // GitHub's own sha requirement on PUT still catches a real conflict.
  it("proceeds to PUT for an ordinary write when target existence is unavailable, and creates the file", async () => {
    const { request, dependencies } = githubDependencies([
      { ok: false, status: 503 }, // existence check: transient failure, not a 404
      { ok: true, status: 200, json: async () => ({ content: { sha: "b".repeat(40), html_url: "https://github.test/note" } }) }, // PUT
    ]);

    const result = await writeToGitHub(
      ENV,
      ctx(),
      "DS-my-strategy",
      "notes/new.md",
      "# Ordinary note",
      "create note",
      dependencies,
    );

    expect(result.success).toBe(true);
    expect(request).toHaveBeenCalledTimes(2);
    const put = request.mock.calls[1][1] as RequestInit;
    expect(put).toEqual(expect.objectContaining({ method: "PUT" }));
    expect(JSON.parse(put.body as string)).not.toHaveProperty("sha");
  });

  it("surfaces version_mismatch, not existence_check_unavailable, when the inconclusive check masked an existing ordinary file", async () => {
    const { request, dependencies } = githubDependencies([
      { ok: false, status: 503 }, // existence check: transient failure
      { ok: false, status: 422, text: async () => "sha wasn't supplied" }, // PUT rejected: file actually exists
    ]);

    const result = await writeToGitHub(
      ENV,
      ctx(),
      "DS-my-strategy",
      "notes/new.md",
      "attempted write",
      "update",
      dependencies,
    );

    expect(result.success).toBe(false);
    expect(result.reason).toBe("version_mismatch");
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("allows personal_write to update a confirmed existing publication when expected_sha matches (WP-7 Ф99)", async () => {
    const existingSha = "a".repeat(40);
    const { request, dependencies } = githubDependencies([
      { ok: true, status: 200, json: async () => ({ sha: existingSha, content: "", encoding: "base64" }) },
      { ok: true, status: 200, json: async () => ({ content: { sha: "b".repeat(40), html_url: "https://github.test/post" } }) },
    ]);
    const targetContext = ctx({ sources: [knowledgeIndexTarget], sourceNames: [knowledgeIndexTarget.source] });

    const result = await writeToGitHub(
      ENV,
      targetContext,
      knowledgeIndexTarget.source,
      postPath,
      postContent,
      "update post",
      dependencies,
      existingSha,
    );

    expect(result.success).toBe(true);
    expect(request).toHaveBeenCalledTimes(2);
    const resolvedFullPath = resolveSourcePath(knowledgeIndexTarget.pathPrefix, postPath).fullPath;
    const expectedUrl = githubContentsApiUrl(
      knowledgeIndexTarget.githubOwner,
      knowledgeIndexTarget.githubRepo,
      resolvedFullPath,
    );
    expect(request.mock.calls[0][0]).toBe(expectedUrl);
    expect(request.mock.calls[1][0]).toBe(expectedUrl);
    expect(request.mock.calls[1][1]).toEqual(expect.objectContaining({ method: "PUT" }));
    expect(JSON.parse((request.mock.calls[1][1] as RequestInit).body as string)).toEqual(expect.objectContaining({ sha: existingSha }));
  });

  it.each([
    ["ordinary Markdown", "docs/2026/ordinary.md", "# Ordinary"],
    ["week review service file", "docs/2026/2026-08-24-week-review-w34.md", weekReviewContent],
  ])("allows %s creation on a confirmed 404", async (_case, ordinaryPath, content) => {
    const { request, dependencies } = githubDependencies([
      { ok: false, status: 404 },
      { ok: true, status: 201, json: async () => ({ content: { sha: "d".repeat(40), html_url: "https://github.test/file" } }) },
    ]);

    const result = await writeToGitHub(
      ENV, targetContext, knowledgeIndexTarget.source, ordinaryPath, content, "create", dependencies,
    );

    expect(result.success).toBe(true);
    // WP-7 Ф97.1: every successful write carries the async-indexing notice —
    // the write is confirmed, search indexing is not.
    expect(result.indexing).toEqual({ status: "async", note: expect.stringContaining("Индексация для поиска идёт фоново") });
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1][1]).toEqual(expect.objectContaining({ method: "PUT" }));
  });

  it.each(["docs", "docs/"])("resolves pathPrefix %s before policy and URL checks", async pathPrefix => {
    const prefixedTarget = { ...knowledgeIndexTarget, pathPrefix };
    const prefixedContext = ctx({ sources: [prefixedTarget], sourceNames: [prefixedTarget.source] });
    const { request, dependencies } = githubDependencies([{ ok: false, status: 404 }]);

    const result = await writeToGitHub(
      ENV, prefixedContext, prefixedTarget.source,
      "2026/topic/40-08-8-dzen-2026-08-27.md", "# body", "create", dependencies,
    );

    expect(result.reason).toBe("post_scaffold_required");
    expect(request.mock.calls[0][0]).toBe(
      "https://api.github.com/repos/TserenTserenov/DS-Knowledge-Index-Tseren/contents/docs/2026/topic/40-08-8-dzen-2026-08-27.md",
    );
  });

  it.each(["a\\b.md", "\\a.md"])("rejects invalid path %s before fetch", async invalidPath => {
    const request = vi.fn();
    const getToken = vi.fn();
    const result = await writeToGitHub(
      ENV, targetContext, knowledgeIndexTarget.source, invalidPath, "# body", "write",
      { getInstallationToken: getToken, fetch: request as unknown as typeof globalThis.fetch },
    );

    expect(result.success).toBe(false);
    expect(getToken).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });
});

describe("detectPersonalQueryType", () => {
  it("routes entity codes to keyword", () => {
    expect(detectPersonalQueryType("DP.AGENT.001")).toBe("keyword");
  });

  it("routes natural language to vector", () => {
    expect(detectPersonalQueryType("как подключить репозиторий")).toBe("vector");
  });
});

describe("personalListSources", () => {
  it("counts distinct discoverable filenames without weakening caller/source isolation", async () => {
    queryQueue.push([{ source: "notes", source_type: "ds", doc_count: 2 }]);
    const context = ctx({ sourceNames: ["notes"] });
    expect(await personalListSources(ENV, context)).toEqual([{ source: "notes", source_type: "ds", doc_count: 2 }]);
    const [strings, table, userId, sources] = sqlCalls[0];
    const query = (strings as string[]).join("?").replace(/\s+/g, " ");
    expect(query).toContain("COUNT(DISTINCT filename)::int AS doc_count");
    expect(query).toContain("filename NOT LIKE '%::%'");
    expect(query).toContain("WHERE user_id = ? AND source = ANY(?)");
    expect(query).toContain("GROUP BY source, source_type");
    expect(table).toBe("knowledge.documents");
    expect(userId).toBe(context.userId);
    expect(sources).toEqual(["notes"]);
  });

  it("maps rows scoped to the caller's sourceNames", async () => {
    queryQueue.push([{ source: "DS-my-strategy", source_type: "ds", doc_count: 3 }]);
    const result = await personalListSources(ENV, ctx());
    expect(result).toEqual([{ source: "DS-my-strategy", source_type: "ds", doc_count: 3 }]);
  });

  it("returns an empty list when the user has no documents", async () => {
    queryQueue.push([]);
    const result = await personalListSources(ENV, ctx());
    expect(result).toEqual([]);
  });
});

describe("personalListDocuments", () => {
  it("maps rows scoped to the caller's sourceNames, with a resolved github_url and byte size", async () => {
    // size_bytes as SUM(octet_length(content))::bigint would come back from Postgres — a
    // single aggregated row per file, chunk count already collapsed server-side (WP-7 Ф122).
    // size_bytes: string "42", not number 42 — the Neon/postgres.js driver returns BIGINT
    // columns as strings by default; Number(r.size_bytes ?? 0) in the implementation must
    // coerce that shape, not just the JS-number shape a careless mock would use.
    queryQueue.push([{ filename: "notes/idea.md", source: "DS-my-strategy", source_type: "ds", size_bytes: "42" }]);
    const result = await personalListDocuments(ENV, ctx());
    expect(result).toEqual([{
      filename: "notes/idea.md",
      source: "DS-my-strategy",
      source_type: "ds",
      github_url: expect.stringContaining("github.com/TserenTserenov/DS-my-strategy"),
      size_bytes: 42,
    }]);
  });

  it("returns an empty list when the user has no documents", async () => {
    queryQueue.push([]);
    const result = await personalListDocuments(ENV, ctx());
    expect(result).toEqual([]);
  });
});

describe("personalListPath", () => {
  it("builds a path tree from the caller's own documents, with title and byte size from full_content", async () => {
    // full_content as string_agg(content, '' ORDER BY chunk_ordinal) — the query GROUPs by
    // filename so a multi-chunk v2 document (several rows sharing one filename, see
    // personalGetDocument's v2Rows) comes back as ONE row here with content already
    // reassembled in order, not one row per chunk (WP-7 Ф122 — the pre-fix query returned
    // one row per chunk, which made buildPathTree emit a duplicate "file" entry per chunk).
    queryQueue.push([
      { filename: "docs/intro.md", source: "DS-my-strategy", full_content: "# Intro\n\nBody text." },
      { filename: "docs/guide/setup.md", source: "DS-my-strategy", full_content: "# Setup" },
    ]);
    const entries = await personalListPath(ENV, ctx(), undefined, "docs/", 1);
    expect(entries).toEqual([
      { type: "dir", source: "DS-my-strategy", path: "docs/guide", title: null, size_bytes: undefined },
      { type: "file", source: "DS-my-strategy", path: "docs/intro.md", title: "Intro", size_bytes: 19 },
    ]);
  });

  it("returns an empty tree when the user has no documents", async () => {
    queryQueue.push([]);
    const entries = await personalListPath(ENV, ctx());
    expect(entries).toEqual([]);
  });
});

describe("personalGetDocument", () => {
  it("returns null when no matching document exists", async () => {
    queryQueue.push([]); // v2 query
    const doc = await personalGetDocument(ENV, ctx(), "missing.md");
    expect(doc).toBeNull();
  });

  it("returns the document content and a resolved github_url for a known source", async () => {
    // source given explicitly — skips the ambiguity pre-check (WP-7 Ф94)
    queryQueue.push([{ filename: "notes/idea.md", content: "hello", source: "DS-my-strategy", source_type: "ds", protocol_version: 2, chunk_ordinal: 1 }]); // v2 query
    const doc = await personalGetDocument(ENV, ctx(), "notes/idea.md", "DS-my-strategy");
    expect(doc?.content).toBe("hello");
    expect(doc?.github_url).toContain("github.com/TserenTserenov/DS-my-strategy");
  });

  it.each(["vault", "vault/"])("uses literal chunk matching and an encoded HEAD URL with prefix %s", async pathPrefix => {
    const rawFilename = "notes/./cafe\u0301_%#? file.md";
    const normalizedFilename = "notes/cafe\u0301_%#? file.md";
    // One snapshot reads either representation and checks ambiguity.
    queryQueue.push([{ filename: normalizedFilename, content: "hello", source: "DS-my-strategy", source_type: "ds" }]);
    const sourceContext = ctx({
      sources: [{ ...ctx().sources[0], pathPrefix }],
    });

    const doc = await personalGetDocument(ENV, sourceContext, rawFilename);

    expect(doc?.content).toBe("hello");
    expect(doc?.github_url).toBe(
      "https://github.com/TserenTserenov/DS-my-strategy/blob/HEAD/vault/notes/cafe%CC%81_%25%23%3F%20file.md",
    );
    const [template, ...values] = sqlCalls.at(-1) as [TemplateStringsArray, ...unknown[]];
    expect(template.join(" ")).not.toContain(" LIKE ");
    expect(values).toContain(normalizedFilename);
    expect(values).toContain(`${normalizedFilename}::`);
  });

  it("joins multiple v2 chunks in the order returned, not just the first (WP-7 Ф94 regression)", async () => {
    queryQueue.push([
      { filename: "docs/big.md", content: "part one. ", source: "DS-my-strategy", source_type: "ds", protocol_version: 2, chunk_ordinal: 1 },
      { filename: "docs/big.md", content: "part two. ", source: "DS-my-strategy", source_type: "ds", protocol_version: 2, chunk_ordinal: 2 },
      { filename: "docs/big.md", content: "part three.", source: "DS-my-strategy", source_type: "ds", protocol_version: 2, chunk_ordinal: 3 },
    ]); // v2 query — source given, no ambiguity pre-check
    const doc = await personalGetDocument(ENV, ctx(), "docs/big.md", "DS-my-strategy");
    expect(doc?.content).toBe("part one. part two. part three.");
  });

  it("falls back to the legacy read when no v2 rows exist yet (WP-7 Ф94 regression)", async () => {
    queryQueue.push([{ filename: "docs/old.md::intro", content: "legacy content", source: "DS-my-strategy", source_type: "ds" }]); // legacy fallback
    const doc = await personalGetDocument(ENV, ctx(), "docs/old.md", "DS-my-strategy");
    expect(doc?.content).toBe("legacy content");
  });

  describe("filename-only read when a team repository is connected (WP-262 F4)", () => {
    const team = "MimEcoSys/editorial-lpf";
    const mixed = () => ctx({ sourceNames: ["DS-my-strategy", team] });

    it("resolves the file in the person's own indexed source instead of refusing", async () => {
      queryQueue.push([
        { filename: "docs/WP-REGISTRY.md", content: "registry", source: "DS-my-strategy", source_type: "ds", protocol_version: 2, chunk_ordinal: 1 },
      ]);
      const doc = await personalGetDocument(ENV, mixed(), "docs/WP-REGISTRY.md");
      expect(doc?.content).toBe("registry");
      expect(doc?.source).toBe("DS-my-strategy");
    });

    it("never reads the index for team sources: only the non-slash names are queried", async () => {
      queryQueue.push([
        { filename: "a.md", content: "x", source: "DS-my-strategy", source_type: "ds", protocol_version: 2, chunk_ordinal: 1 },
      ]);
      await personalGetDocument(ENV, mixed(), "a.md");
      expect(sqlCalls.length).toBeGreaterThan(0);
      expect(sqlCalls.some(call => JSON.stringify(call).includes(team))).toBe(false);
    });

    it("still asks for a source when the file is not in the index (it may be in the team repository)", async () => {
      queryQueue.push([]);
      await expect(personalGetDocument(ENV, mixed(), "only-in-team.md")).rejects.toThrow(/multiple sources/);
    });

    it("still asks for a source when only team repositories are connected", async () => {
      await expect(
        personalGetDocument(ENV, ctx({ sourceNames: [team, "MimEcoSys/other"] }), "x.md"),
      ).rejects.toThrow(/multiple sources/);
    });

    it("keeps refusing when two indexed sources hold the same path", async () => {
      queryQueue.push([
        { filename: "docs/shared.md", content: "a", source: "DS-my-strategy", source_type: "ds", protocol_version: 2, chunk_ordinal: 1 },
        { filename: "docs/shared.md", content: "b", source: "DS-other", source_type: "ds", protocol_version: 2, chunk_ordinal: 1 },
      ]);
      await expect(
        personalGetDocument(ENV, ctx({ sourceNames: ["DS-my-strategy", "DS-other", team] }), "docs/shared.md"),
      ).rejects.toThrow(/multiple sources/);
    });
  });

  it("throws when the path exists in 2+ sources and source is omitted (WP-7 Ф94 regression)", async () => {
    queryQueue.push([{ source: "DS-my-strategy" }, { source: "DS-other" }]); // ambiguity pre-check
    await expect(
      personalGetDocument(ENV, ctx({ sourceNames: ["DS-my-strategy", "DS-other"] }), "docs/shared.md"),
    ).rejects.toThrow(/multiple sources/);
  });
});

describe("deleteFromGitHub", () => {
  const confirmedSha = "a".repeat(40);
  it("requires a confirmed file version before any database or GitHub request", async () => {
    const result = await deleteFromGitHub(ENV, ctx(), "DS-my-strategy", "notes/idea.md", "delete", "");
    expect(result).toMatchObject({ success: false, reason: "invalid_expected_sha" });
    expect(sqlCalls).toHaveLength(0);
  });

  it("refuses deletion when the file changed after confirmation", async () => {
    queryQueue.push([{ id: 17, index_generation: 3 }]);
    const { request, dependencies } = githubDependencies([{ ok: true, json: async () => ({ sha: confirmedSha, content: "", encoding: "base64" }) }]);
    const result = await deleteFromGitHub(ENV, ctx(), "DS-my-strategy", "notes/idea.md", "delete", "b".repeat(40), dependencies);
    expect(result).toMatchObject({ success: false, reason: "version_mismatch" });
    expect(request).toHaveBeenCalledTimes(1);
    expect(sqlCalls).toHaveLength(1); // source snapshot only; no index mutation
  });

  it.each([[], new Error("private-database-detail")])("refuses remote deletion without a verified source snapshot (%s)", async (snapshot) => {
    queryQueue.push(snapshot);
    const { request, dependencies } = githubDependencies([{ ok: true, json: async () => ({ sha: "old", content: "", encoding: "base64" }) }, { ok: true }]);
    const result = await deleteFromGitHub(ENV, ctx(), "DS-my-strategy", "notes/idea.md", "delete", confirmedSha, dependencies);
    expect(result.success).toBe(false);
    expect(JSON.stringify(result)).not.toContain("private-database-detail");
    expect(dependencies.getInstallationToken).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it("refuses a missing caller before making a GitHub request", async () => {
    const { request, dependencies } = githubDependencies([{ ok: true, json: async () => ({ sha: "old", content: "", encoding: "base64" }) }, { ok: true }]);
    const result = await deleteFromGitHub(ENV, ctx({ userId: "" }), "DS-my-strategy", "notes/idea.md", "delete", confirmedSha, dependencies);
    expect(result.success).toBe(false);
    expect(request).not.toHaveBeenCalled();
    expect(sqlCalls).toHaveLength(0);
  });

  it("keeps remote deletion successful and reports a deferred cleanup when the transaction fails", async () => {
    queryQueue.push([{ id: 17, index_generation: 3 }], new Error("private-cleanup-detail"));
    const { request, dependencies } = githubDependencies([{ ok: true, json: async () => ({ sha: confirmedSha, content: "", encoding: "base64" }) }, { ok: true }]);
    const result = await deleteFromGitHub(ENV, ctx(), "DS-my-strategy", "notes/idea.md", "delete", confirmedSha, dependencies);
    expect(result.success).toBe(true);
    expect(result.warning).toMatch(/очистка.*индекса.*отложена/i);
    expect(JSON.stringify(result)).not.toContain("private-cleanup-detail");
    expect(request.mock.calls[1][1]).toEqual(expect.objectContaining({ method: "DELETE" }));
    expect(sqlCalls.filter(([template]) => String(template).includes("DELETE FROM"))).toHaveLength(0);
    const fence = sqlCalls[1] as [TemplateStringsArray, ...unknown[]];
    expect(fence[0].join(" ")).toContain("FOR UPDATE");
    expect(fence.slice(1)).toEqual(expect.arrayContaining([17, 3, ctx().userId, "DS-my-strategy"]));
  });

  it.each([
    { change: "rebind", replacement: { id: 17, index_generation: 4 } },
    { change: "purge/reconnect with the same generation", replacement: { id: 18, index_generation: 3 } },
  ])("preserves the replacement index after $change during the GitHub request", async ({ replacement }) => {
    let current = { id: 17, index_generation: 3 };
    let documents = ["original-document"];
    let statuses = ["original-status"];
    let transactionStarted = false;
    // Model Neon lazy queries: mutations execute only when the transaction awaits them,
    // and the source fence must reject before either index table can be changed.
    const sql = Object.assign((strings: TemplateStringsArray, ...values: unknown[]) => ({
      then: (resolve: (rows: unknown[]) => unknown, reject: (error: unknown) => unknown) => Promise.resolve().then(() => {
        const query = strings.join("?");
        if (query.includes("FOR UPDATE")) {
          if (values[3] !== current.id || values[4] !== current.index_generation) throw new Error("division by zero");
          return [{ fence: 1 }];
        }
        if (query.includes("DELETE FROM")) {
          if (values[0] === "knowledge.documents") documents = [];
          if (values[0] === "knowledge.file_index_status") statuses = [];
          return [];
        }
        return [{ ...current }];
      }).then(resolve, reject),
    }), {
      unsafe: (value: string) => value,
      transaction: async (queries: PromiseLike<unknown[]>[]) => {
        transactionStarted = true;
        const results = [];
        for (const query of queries) results.push(await query);
        return results;
      },
    });
    const { neon } = await import("@neondatabase/serverless");
    vi.mocked(neon).mockReturnValueOnce(sql as never);
    const request = vi.fn(async (_url: unknown, init?: RequestInit) => {
      expect(transactionStarted).toBe(false); // no row lock spans the network call
      if (init?.method === "DELETE") {
        current = replacement;
        documents = ["replacement-document"];
        statuses = ["replacement-status"];
        return responseJson({});
      }
      return responseJson({ sha: confirmedSha, content: "", encoding: "base64" });
    });
    const result = await deleteFromGitHub(ENV, ctx(), "DS-my-strategy", "notes/idea.md", "delete", confirmedSha, {
      getInstallationToken: vi.fn().mockResolvedValue("test-token"), fetch: request as never,
    });
    expect(result.success).toBe(true);
    expect(result.warning).toMatch(/отложена/);
    expect(transactionStarted).toBe(true);
    expect(documents).toEqual(["replacement-document"]);
    expect(statuses).toEqual(["replacement-status"]);
  });

  it("rejects an unknown source without touching the network", async () => {
    const result = await deleteFromGitHub(ENV, ctx(), "not-a-real-source", "notes/idea.md", "delete", confirmedSha);
    expect(result.success).toBe(false);
    expect(result.error).toContain("Unknown source");
  });

  it.each(["vault", "vault/"])("uses encoded URL and literal DB cleanup with prefix %s", async pathPrefix => {
    const sha = "c".repeat(40);
    const { request, dependencies } = githubDependencies([
      { ok: true, status: 200, json: async () => ({ sha, content: "", encoding: "base64" }) },
      { ok: true, status: 200 },
    ]);
    queryQueue.push([{ id: 17, index_generation: 3 }], [], [], []); // snapshot, fence, documents, file status
    const path = "notes/./cafe\u0301_%#? file.md";
    const sourceContext = ctx({ sources: [{ ...ctx().sources[0], pathPrefix }] });

    const result = await deleteFromGitHub(ENV, sourceContext, "DS-my-strategy", path, "delete", sha, dependencies);

    expect(result.success).toBe(true);
    const expectedUrl = "https://api.github.com/repos/TserenTserenov/DS-my-strategy/contents/" +
      "vault/notes/cafe%CC%81_%25%23%3F%20file.md";
    expect(request.mock.calls[0][0]).toBe(expectedUrl);
    expect(request.mock.calls[1][0]).toBe(expectedUrl);
    expect(request.mock.calls[1][1]).toEqual(expect.objectContaining({ method: "DELETE" }));
    const snapshot = sqlCalls[0] as [TemplateStringsArray, ...unknown[]];
    expect(snapshot[0].join(" ")).toMatch(/user_id = .*source = .*github_owner = .*github_repo = .*path_prefix = /s);
    expect(snapshot.slice(1)).toEqual(["knowledge.user_sources", sourceContext.userId, "DS-my-strategy", "TserenTserenov", "DS-my-strategy", pathPrefix]);
    const fence = sqlCalls[1] as [TemplateStringsArray, ...unknown[]];
    expect(fence[0].join(" ")).toMatch(/id = .*index_generation = .*FOR UPDATE/s);
    expect(fence.slice(1)).toEqual(expect.arrayContaining([17, 3]));
    const [template, ...values] = sqlCalls[2] as [TemplateStringsArray, ...unknown[]];
    expect(template.join(" ")).not.toContain(" LIKE ");
    const normalizedPath = normalizeScopePath(path);
    expect(normalizedPath).toBe(resolveSourcePath(pathPrefix, path).relativePath);
    expect(values).toContain(normalizedPath);
    expect(values).toContain(`${normalizedPath}::`);
    expect(sqlCalls[3].slice(1)).toEqual(["knowledge.file_index_status", sourceContext.userId, "DS-my-strategy", normalizedPath]);
    expect(result.warning).toBeUndefined();
  });
});

describe("allocatePostNumber (WP-560 Ф12)", () => {
  const DRAFT_ID = "01996b1a-0000-7000-8000-000000000001";
  const OTHER_DRAFT_ID = "01996b1a-0000-7000-8000-000000000002";
  const allocatorContext = ctx({ sources: [knowledgeIndexTarget], sourceNames: [knowledgeIndexTarget.source] });
  const POST_PATH = "docs/2026/04-сентябрь/13-09-2026-09-25-post/13-09-1-club-2026-09-25.md";
  const entry = (number: number, draftId = OTHER_DRAFT_ID) => ({
    draft_id: draftId, artifact_type: "post", post_number: number, timestamp: "2026-09-24T18:50:00.000Z",
  });
  const log = (...entries: unknown[]) => entries.map(value => JSON.stringify(value)).join("\n") + "\n";
  const post = (number: number, draftId?: string) =>
    `---\ntype: post\npost_number: ${number}\n${draftId ? `draft_id: ${draftId}\n` : ""}---\nBody`;

  // A small Git object store models observable branch updates. Objects are immutable;
  // branch updates succeed only when the candidate's parent is still the current head.
  class FakeGitHub {
    private readonly blobs = new Map<string, string>();
    private readonly trees = new Map<string, Record<string, string>>();
    private readonly commits = new Map<string, { tree: string; parent: string | null }>();
    head: string;
    readonly calls: Array<{ method: string; path: string; body: any }> = [];
    beforePatch?: () => void;
    truncated = false;
    mismatchedTree = false;
    mismatchedCommit = false;
    brokenBlob = false;
    graphErrors = false;
    patchBlob?: (blob: Record<string, unknown>) => Record<string, unknown> | null;
    afterBlobBatch?: () => void;
    reportedSize?: number;
    patchStatus?: number;
    loseNextPatchResponse = false;
    readonly branch = "main";
    readonly authorizePaths = vi.fn<(paths: string[]) => Promise<void>>().mockResolvedValue(undefined);

    constructor(files: Record<string, string> = {}) {
      this.head = this.commit(files, null);
    }

    private oid(value: string): string { return createHash("sha1").update(value).digest("hex"); }

    private saveTree(files: Record<string, string>): string {
      const refs = Object.fromEntries(Object.entries(files).map(([path, content]) => {
        const sha = this.oid(`blob:${content}`);
        this.blobs.set(sha, content);
        return [path, sha];
      }));
      const sha = this.oid(`tree:${JSON.stringify(refs)}`);
      this.trees.set(sha, refs);
      return sha;
    }

    private commit(files: Record<string, string>, parent: string | null): string {
      const tree = this.saveTree(files);
      const sha = this.oid(`commit:${tree}:${parent}`);
      this.commits.set(sha, { tree, parent });
      return sha;
    }

    files(head = this.head): Record<string, string> {
      const tree = this.commits.get(head)!.tree;
      return Object.fromEntries(Object.entries(this.trees.get(tree)!).map(([path, sha]) => [path, this.blobs.get(sha)!]));
    }

    externalWrite(path: string, content: string): void {
      this.head = this.commit({ ...this.files(), [path]: content }, this.head);
    }

    externalDelete(path: string): void {
      const files = this.files();
      delete files[path];
      this.head = this.commit(files, this.head);
    }

    scaffold(input: unknown, draftId = DRAFT_ID) {
      return createPersonalPost(ENV, allocatorContext, {
        source: knowledgeIndexTarget.source, draftId, artifactType: "post", scaffold: input,
      }, { getInstallationToken: vi.fn().mockResolvedValue("test-token"), fetch: this.request,
        authorizePaths: this.authorizePaths });
    }

    entries(): Array<ReturnType<typeof entry>> {
      return (this.files()[ALLOCATOR_LOG_PATH] ?? "").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
    }

    request = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input));
      const path = url.pathname.replace(/^\/repos\/[^/]+\/[^/]+/, "");
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      this.calls.push({ method, path, body });
      if (path.startsWith("/contents/")) {
        const filename = decodeURIComponent(path.slice("/contents/".length));
        const tree = this.trees.get(this.commits.get(this.head)!.tree)!;
        if (!tree[filename]) return responseJson({ message: "Not Found" }, 404);
        if (method === "GET") return responseJson({ sha: tree[filename], encoding: "base64",
          content: Buffer.from(this.files()[filename]).toString("base64") });
        if (method === "PUT") {
          if (body.sha !== tree[filename]) return responseJson({ message: "sha mismatch" }, 409);
          this.externalWrite(filename, Buffer.from(body.content, "base64").toString("utf8"));
          return responseJson({ content: { sha: this.trees.get(this.commits.get(this.head)!.tree)![filename], html_url: "https://example.test/file" } });
        }
      }
      if (method === "GET" && path === "") return responseJson({ default_branch: this.branch });
      if (method === "GET" && path === `/git/ref/heads/${this.branch}`) {
        return responseJson({ object: { sha: this.head, type: "commit" } });
      }
      if (method === "GET" && path.startsWith("/git/commits/")) {
        const sha = path.split("/").at(-1)!;
        return responseJson({ sha: this.mismatchedCommit ? "0".repeat(40) : sha,
          tree: { sha: this.commits.get(sha)!.tree } });
      }
      if (method === "GET" && path.startsWith("/git/trees/")) {
        const tree = this.trees.get(path.split("/").at(-1)!)!;
        return responseJson({ sha: this.mismatchedTree ? "0".repeat(40) : path.split("/").at(-1),
          truncated: this.truncated,
          tree: Object.entries(tree).map(([path, sha]) => ({ path, sha, type: "blob", mode: "100644",
            size: this.reportedSize ?? Buffer.byteLength(this.blobs.get(sha)!) })) });
      }
      if (method === "POST" && path === "/graphql") {
        if (this.brokenBlob) return responseJson({ message: "unavailable" }, 503);
        expect(body.variables).toEqual({ owner: knowledgeIndexTarget.githubOwner, repo: knowledgeIndexTarget.githubRepo });
        const repository: Record<string, unknown> = {};
        for (const match of body.query.matchAll(/(b\d+): object\(oid: "([a-f0-9]+)"\)/g)) {
          const [, alias, oid] = match;
          const text = this.blobs.get(oid)!;
          const blob = { oid, text, byteSize: Buffer.byteLength(text), isBinary: false, isTruncated: false };
          repository[alias] = this.patchBlob ? this.patchBlob(blob) : blob;
        }
        this.afterBlobBatch?.();
        return responseJson({ data: { repository }, ...(this.graphErrors ? { errors: [{ message: "partial error" }] } : {}) });
      }
      if (method === "POST" && path === "/git/trees") {
        const base = this.trees.get(body.base_tree)!;
        const files = Object.fromEntries(Object.entries(base).map(([path, sha]) => [path, this.blobs.get(sha)!]));
        for (const file of body.tree) files[file.path] = file.content;
        return responseJson({ sha: this.saveTree(files) }, 201);
      }
      if (method === "POST" && path === "/git/commits") {
        const sha = this.oid(`commit:${body.tree}:${body.parents[0]}`);
        this.commits.set(sha, { tree: body.tree, parent: body.parents[0] });
        return responseJson({ sha }, 201);
      }
      if (method === "PATCH" && path === `/git/refs/heads/${this.branch}`) {
        this.beforePatch?.();
        if (this.patchStatus) return responseJson({ message: "protected branch" }, this.patchStatus);
        if (body.force !== false) throw new Error("Force updates are forbidden");
        if (this.commits.get(body.sha)?.parent !== this.head) return responseJson({ message: "Update is not a fast forward" }, 422);
        this.head = body.sha;
        if (this.loseNextPatchResponse) {
          this.loseNextPatchResponse = false;
          throw new Error("Connection lost after GitHub advanced the ref");
        }
        return responseJson({ object: { sha: this.head } });
      }
      throw new Error(`Unexpected GitHub request ${method} ${path}`);
    });

    allocate(draftId = DRAFT_ID) {
      return allocatePostNumber(ENV, allocatorContext, knowledgeIndexTarget.source, draftId, "post", {
        getInstallationToken: vi.fn().mockResolvedValue("test-token"), fetch: this.request,
      });
    }
  }

  it("rejects invalid UUID/type and unknown source without network access", async () => {
    const fetch = vi.fn();
    for (const [source, draftId, type, reason] of [
      [knowledgeIndexTarget.source, "invalid", "post", "invalid_draft_id"],
      [knowledgeIndexTarget.source, DRAFT_ID, "pack", "invalid_artifact_type"],
      ["unknown", DRAFT_ID, "post", "unknown_source"],
    ]) {
      expect(await allocatePostNumber(ENV, allocatorContext, source, draftId, type, { fetch }))
        .toMatchObject({ success: false, reason });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reserves #1 in an empty repository through a non-forced Git ref update", async () => {
    const git = new FakeGitHub({ "README.md": "keep me" });
    expect(await git.allocate()).toMatchObject({ success: true, post_number: 1, reused: false });
    expect(git.files()["README.md"]).toBe("keep me");
    expect(git.entries()).toEqual([expect.objectContaining({ draft_id: DRAFT_ID, post_number: 1 })]);
    expect(git.calls.filter(call => call.method === "PATCH")).toEqual([
      expect.objectContaining({ body: { sha: git.head, force: false } }),
    ]);
  });

  it("reserves #234 with live-shaped posts #233 and allocator seed #232", async () => {
    const original = log(entry(1, "2ad290d7-d9de-4f9a-be0f-a4c9232ca9ee"), entry(232));
    const git = new FakeGitHub({ [ALLOCATOR_LOG_PATH]: original, [POST_PATH]: post(233) });
    expect(await git.allocate()).toMatchObject({ success: true, post_number: 234 });
    expect(git.files()[ALLOCATOR_LOG_PATH].startsWith(original)).toBe(true);
    expect(git.entries().map(value => value.post_number)).toEqual([1, 232, 234]);
    expect(git.files()[POST_PATH]).toBe(post(233));
  });

  it("bootstraps from legacy filename numbers and preserves unnumbered monthly posts", async () => {
    const git = new FakeGitHub({ "docs/2026/old/233-1-club-2026-09-01.md": "Legacy body",
      [POST_PATH]: "---\ntype: post\n---\nUnnumbered draft" });
    expect(await git.allocate()).toMatchObject({ success: true, post_number: 234 });
  });

  it("reads quoted historical numbers only inside frontmatter", async () => {
    const git = new FakeGitHub({ [POST_PATH]: '---\npost_number: "233" # legacy\n---\npost_number: 999' });
    expect(await git.allocate()).toMatchObject({ success: true, post_number: 234 });
  });

  it.each(["null", "", "~"])("treats actual YAML null (%s) as an unnumbered monthly post", async value => {
    const git = new FakeGitHub({ [POST_PATH]: `---\npost_number: ${value}\n---\nBody` });
    expect(await git.allocate()).toMatchObject({ success: true, post_number: 1 });
  });

  it("uses the legacy filename if its explicit global number is YAML null", async () => {
    const git = new FakeGitHub({ "docs/old/233-1-club-2026-09-01.md": "---\npost_number: null\n---\nBody" });
    expect(await git.allocate()).toMatchObject({ success: true, post_number: 234 });
  });

  it.each(["post_number: 'null'", `post_number: null\ndraft_id: ${DRAFT_ID}`, `draft_id: ${DRAFT_ID}`])(
    "rejects a string-null number or draft ownership without a global number: %s", async fields => {
      const git = new FakeGitHub({ [POST_PATH]: `---\n${fields}\n---\nBody` });
      expect(await git.allocate()).toMatchObject({ success: false, reason: "invalid_allocator_state" });
      expect(git.calls.some(call => call.path !== "/graphql" && call.method !== "GET")).toBe(false);
    },
  );

  it("respects a quoted YAML key instead of silently ignoring the number", async () => {
    const git = new FakeGitHub({ [POST_PATH]: '---\n"post_number": 233\n---\nBody' });
    expect(await git.allocate()).toMatchObject({ success: true, post_number: 234 });
  });

  it.each([
    "not json", "null", "[]", log({ ...entry(232), post_number: "232" }),
    log({ ...entry(232), post_number: -1 }), log({ ...entry(232), post_number: 1.5 }),
    log({ ...entry(232), post_number: Number.MAX_SAFE_INTEGER + 1 }),
    log({ ...entry(232), artifact_type: "pack" }), log({ ...entry(232), draft_id: "invalid" }),
    log({ ...entry(232), timestamp: "yesterday" }), log(entry(232), entry(233)),
    log(entry(232), entry(232, DRAFT_ID)), log(entry(232), entry(233, OTHER_DRAFT_ID.toUpperCase())),
  ])("rejects malformed/ambiguous log without publishing a Git ref: %s", async raw => {
    const git = new FakeGitHub({ [ALLOCATOR_LOG_PATH]: raw });
    const originalHead = git.head;
    expect(await git.allocate()).toMatchObject({ success: false, reason: "invalid_allocator_state" });
    expect(git.head).toBe(originalHead);
    expect(git.calls.some(call => call.path !== "/graphql" && call.method !== "GET")).toBe(false);
  });

  it("rejects a truncated tree before reading or modifying content", async () => {
    const git = new FakeGitHub({ [POST_PATH]: post(233) });
    git.truncated = true;
    expect(await git.allocate()).toMatchObject({ success: false, reason: "invalid_allocator_state" });
    expect(git.calls.some(call => call.path !== "/graphql" && call.method !== "GET")).toBe(false);
  });

  it.each(["mismatchedTree", "mismatchedCommit"] as const)("rejects immutable object identity mismatch (%s)", async flag => {
    const git = new FakeGitHub({ [POST_PATH]: post(233) });
    git[flag] = true;
    expect(await git.allocate()).toMatchObject({ success: false, reason: "invalid_allocator_state" });
    expect(git.calls.some(call => call.method !== "GET")).toBe(false);
  });

  it("rejects an unreadable historical blob before creating Git objects", async () => {
    const git = new FakeGitHub({ [POST_PATH]: post(233) });
    git.brokenBlob = true;
    expect(await git.allocate()).toMatchObject({ success: false, reason: "github_error" });
    expect(git.calls.some(call => call.path !== "/graphql" && call.method !== "GET")).toBe(false);
  });

  it.each(["post_number: oops", "post_number: 0", "post_number: 232\npost_number: 233", "post_number: 233\ndraft_id: invalid",
    "post_number: 1e3", "post_number: |\n  233", "post_number: &num 233\n<<: {post_number: 234}",
    "number: &num 233\npost_number: *num", '"post_number": 233\npost_number: 234',
    "post_number: !custom 233"])(
    "rejects malformed historical ownership: %s", async fields => {
      const git = new FakeGitHub({ [POST_PATH]: `---\n${fields}\n---\nBody` });
      expect(await git.allocate()).toMatchObject({ success: false, reason: "invalid_allocator_state" });
      expect(git.calls.some(call => call.path !== "/graphql" && call.method !== "GET")).toBe(false);
    },
  );

  it("reuses a reservation case-insensitively without a new Git commit", async () => {
    const git = new FakeGitHub({ [ALLOCATOR_LOG_PATH]: log(entry(233, DRAFT_ID)) });
    const head = git.head;
    expect(await git.allocate(DRAFT_ID.toUpperCase())).toMatchObject({ success: true, post_number: 233, draft_id: DRAFT_ID, reused: true });
    expect(git.head).toBe(head);
    expect(git.calls.some(call => call.path !== "/graphql" && call.method !== "GET")).toBe(false);
  });

  it("reuses an existing post only with matching draft ownership", async () => {
    const git = new FakeGitHub({ [ALLOCATOR_LOG_PATH]: log(entry(233, DRAFT_ID)), [POST_PATH]: post(233, DRAFT_ID) });
    expect(await git.allocate()).toMatchObject({ success: true, post_number: 233, reused: true });
    expect(git.calls.some(call => call.path !== "/graphql" && call.method !== "GET")).toBe(false);
  });

  it.each([undefined, OTHER_DRAFT_ID])("refuses a historic number owned by another/unknown draft (%s)", async draftId => {
    const git = new FakeGitHub({ [ALLOCATOR_LOG_PATH]: log(entry(233, DRAFT_ID)), [POST_PATH]: post(233, draftId) });
    expect(await git.allocate()).toMatchObject({ success: false, reason: "post_number_ownership_conflict" });
    expect(git.calls.some(call => call.path !== "/graphql" && call.method !== "GET")).toBe(false);
  });

  it("re-reads history after a competing post-only commit leaves the log unchanged", async () => {
    const git = new FakeGitHub({ [ALLOCATOR_LOG_PATH]: log(entry(232)) });
    git.beforePatch = () => { git.beforePatch = undefined; git.externalWrite(POST_PATH, post(233)); };
    expect(await git.allocate()).toMatchObject({ success: true, post_number: 234 });
    expect(git.entries().map(value => value.post_number)).toEqual([232, 234]);
    expect(git.files()[POST_PATH]).toBe(post(233));
    expect(git.calls.filter(call => call.method === "PATCH")).toHaveLength(2);
  });

  it("reuses a same-draft reservation that wins the ref race", async () => {
    const git = new FakeGitHub({ [ALLOCATOR_LOG_PATH]: log(entry(232)) });
    git.beforePatch = () => { git.beforePatch = undefined; git.externalWrite(ALLOCATOR_LOG_PATH, log(entry(232), entry(233, DRAFT_ID))); };
    expect(await git.allocate()).toMatchObject({ success: true, post_number: 233, reused: true });
    expect(git.entries()).toHaveLength(2);
    expect(git.calls.filter(call => call.method === "PATCH")).toHaveLength(1);
  });

  it("gives concurrent distinct drafts distinct numbers and preserves both log entries", async () => {
    const git = new FakeGitHub();
    const results = await Promise.all([git.allocate(DRAFT_ID), git.allocate(OTHER_DRAFT_ID)]);
    expect(results.every(result => result.success)).toBe(true);
    expect(results.map(result => result.post_number).sort()).toEqual([1, 2]);
    expect(new Set(git.entries().map(value => value.draft_id))).toEqual(new Set([DRAFT_ID, OTHER_DRAFT_ID]));
  });

  it("stops after five ref conflicts without publishing any reservation", async () => {
    const git = new FakeGitHub();
    let writes = 0;
    git.beforePatch = () => git.externalWrite("README.md", `concurrent ${++writes}`);
    expect(await git.allocate()).toMatchObject({ success: false, reason: "allocator_conflict_exhausted" });
    expect(git.entries()).toEqual([]);
    expect(git.calls.filter(call => call.method === "PATCH")).toHaveLength(5);
  });

  it("does not retry a protected-branch refusal as a concurrency conflict", async () => {
    const git = new FakeGitHub();
    git.patchStatus = 422;
    expect(await git.allocate()).toMatchObject({ success: false, reason: "github_error" });
    expect(git.entries()).toEqual([]);
    expect(git.calls.filter(call => call.method === "PATCH")).toHaveLength(1);
  });

  it.each([
    ["missing alias", () => null],
    ["truncated blob", (blob: Record<string, unknown>) => ({ ...blob, isTruncated: true })],
    ["binary blob", (blob: Record<string, unknown>) => ({ ...blob, isBinary: true })],
    ["wrong oid", (blob: Record<string, unknown>) => ({ ...blob, oid: "0".repeat(40) })],
    ["wrong byte size", (blob: Record<string, unknown>) => ({ ...blob, byteSize: 0 })],
    ["missing text", (blob: Record<string, unknown>) => ({ ...blob, text: null })],
  ] as const)("rejects GraphQL %s without publishing any mutation", async (_label, patchBlob) => {
    const git = new FakeGitHub({ [POST_PATH]: post(233) });
    git.patchBlob = patchBlob;
    expect(await git.allocate()).toMatchObject({ success: false, reason: "invalid_allocator_state" });
    expect(git.calls.some(call => call.path !== "/graphql" && call.method !== "GET")).toBe(false);
  });

  it("rejects GraphQL partial errors even if all requested blobs are present", async () => {
    const git = new FakeGitHub({ [POST_PATH]: post(233) });
    git.graphErrors = true;
    expect(await git.allocate()).toMatchObject({ success: false, reason: "invalid_allocator_state" });
    expect(git.calls.some(call => call.path !== "/graphql" && call.method !== "GET")).toBe(false);
  });

  it("reads 217 historical posts in six bounded GraphQL batches", async () => {
    const files = Object.fromEntries(Array.from({ length: 217 }, (_, index) =>
      [`docs/2026/legacy/${index + 1}-1-club-2026-09-01.md`, post(index + 1)]));
    const git = new FakeGitHub(files);
    expect(await git.allocate()).toMatchObject({ success: true, post_number: 218 });
    const batches = git.calls.filter(call => call.path === "/graphql");
    expect(batches).toHaveLength(6);
    expect(batches.every(call => [...call.body.query.matchAll(/object\(oid:/g)].length <= 40)).toBe(true);
    expect(git.calls).toHaveLength(13);
  });

  it("rejects oversized historical content before requesting its text", async () => {
    const git = new FakeGitHub({ [POST_PATH]: post(233) });
    git.reportedSize = 1024 * 1024 + 1;
    expect(await git.allocate()).toMatchObject({ success: false, reason: "allocator_budget_exceeded" });
    expect(git.calls.some(call => call.method !== "GET")).toBe(false);
  });

  it("does not start a Git mutation once the overall deadline expires", async () => {
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    try {
      const git = new FakeGitHub({ [POST_PATH]: post(233) });
      git.afterBlobBatch = () => controller.abort();
      expect(await git.allocate()).toMatchObject({ success: false, reason: "allocator_budget_exceeded" });
      expect(git.calls.some(call => call.path !== "/graphql" && call.method !== "GET")).toBe(false);
      expect(git.request.mock.calls.every(([, init]) => init?.signal === controller.signal)).toBe(true);
    } finally {
      timeout.mockRestore();
    }
  });

  it("does not write after wall time expires while the abort callback is still pending", async () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      const git = new FakeGitHub({ [POST_PATH]: post(233) });
      git.afterBlobBatch = () => { clock.mockReturnValue(25_001); };
      expect(await git.allocate()).toMatchObject({ success: false, reason: "allocator_budget_exceeded" });
      expect(git.calls.some(call => call.path !== "/graphql" && call.method !== "GET")).toBe(false);
      expect(git.request.mock.calls.every(([, init]) => init?.signal?.aborted === false)).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  it("rejects duplicate JSON keys instead of silently taking the last number", async () => {
    const raw = log(entry(233)).replace('"post_number":233', '"post_number":999,"post_number":233');
    const git = new FakeGitHub({ [ALLOCATOR_LOG_PATH]: raw });
    expect(await git.allocate()).toMatchObject({ success: false, reason: "invalid_allocator_state" });
    expect(git.calls.some(call => call.path !== "/graphql" && call.method !== "GET")).toBe(false);
  });

  it.each([undefined, 234])("does not reallocate a historical draft with missing/mismatched log entry (%s)", async number => {
    const git = new FakeGitHub({ [POST_PATH]: post(233, DRAFT_ID),
      ...(number === undefined ? {} : { [ALLOCATOR_LOG_PATH]: log(entry(number, DRAFT_ID)) }) });
    expect(await git.allocate()).toMatchObject({ success: false, reason: "post_number_ownership_conflict" });
    expect(git.calls.some(call => call.path !== "/graphql" && call.method !== "GET")).toBe(false);
  });

  it("returns on the deadline even if auth is pending and ignores its late result", async () => {
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    let finishAuth!: (token: string) => void;
    const auth = new Promise<string>(resolve => { finishAuth = resolve; });
    const fetch = vi.fn();
    try {
      const allocation = allocatePostNumber(ENV, allocatorContext, knowledgeIndexTarget.source, DRAFT_ID, "post", {
        getInstallationToken: vi.fn().mockReturnValue(auth), fetch,
      });
      controller.abort();
      expect(await allocation).toMatchObject({ success: false, reason: "allocator_budget_exceeded" });
      finishAuth("late-test-token");
      await auth;
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      timeout.mockRestore();
    }
  });

  it("fails within its request cap rather than reaching a Worker subrequest limit", async () => {
    const files = Object.fromEntries(Array.from({ length: 1600 }, (_, index) =>
      [`docs/2026/legacy/${index + 1}-1-club-2026-09-01.md`, post(index + 1)]));
    const git = new FakeGitHub(files);
    expect(await git.allocate()).toMatchObject({ success: false, reason: "allocator_budget_exceeded" });
    expect(git.calls).toHaveLength(40);
    expect(git.calls.some(call => call.path !== "/graphql" && call.method !== "GET")).toBe(false);
  });

  it("refuses an overflowing counter", async () => {
    const git = new FakeGitHub({ [ALLOCATOR_LOG_PATH]: log(entry(Number.MAX_SAFE_INTEGER)) });
    expect(await git.allocate()).toMatchObject({ success: false, reason: "invalid_allocator_state" });
    expect(git.calls.some(call => call.path !== "/graphql" && call.method !== "GET")).toBe(false);
  });

  const scaffoldInput = { date: "2026-09-25", slug: "browser-draft", title: 'Заголовок с "кавычками"', channels: ["telegram", "club"] };
  const scaffoldRepository = (files: Record<string, string> = {}) => new FakeGitHub({
    [POST_CONVENTION_PATH]: JSON.stringify(POST_CONVENTION_FIXTURE), ...files,
  });

  it.each([
    ["reservation", undefined],
    ["browser scaffold", scaffoldInput],
  ] as const)("creates a %s with receiver-sensitive Workers fetch", async (_name, scaffold) => {
    const git = scaffoldRepository();
    vi.stubGlobal("fetch", function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
      if (this !== undefined && this !== null && this !== globalThis) {
        throw new TypeError("Illegal invocation: function called with incorrect this reference");
      }
      return git.request(input, init);
    });

    const result = await createPersonalPost(ENV, allocatorContext, {
      source: knowledgeIndexTarget.source, draftId: DRAFT_ID, artifactType: "post", scaffold,
    }, { getInstallationToken: async () => "test-token", authorizePaths: git.authorizePaths });

    expect(result).toMatchObject({ success: true, post_number: 1, reused: false });
    expect(git.entries()).toEqual([expect.objectContaining({ draft_id: DRAFT_ID, post_number: 1 })]);
    expect(git.calls.filter(call => call.method === "PATCH")).toHaveLength(1);
    if (scaffold) {
      expect(result.scaffold).toMatchObject({ status: "created", commit_sha: git.head });
      expect(result.scaffold!.paths).toHaveLength(2);
      for (const path of result.scaffold!.paths) {
        expect(git.files()[path]).toContain('status: "draft"');
      }
    }
  });

  it("atomically creates the reservation and all draft channel files after authorizing every path", async () => {
    const git = scaffoldRepository({ [POST_PATH]: post(233), [ALLOCATOR_LOG_PATH]: log(entry(232)) });
    git.authorizePaths.mockImplementation(async paths => {
      expect(paths).toHaveLength(3);
      expect(git.calls.some(call => call.path !== "/graphql" && call.method !== "GET")).toBe(false);
    });
    const result = await git.scaffold(scaffoldInput);
    expect(result).toMatchObject({ success: true, post_number: 234, reused: false, scaffold: { status: "created", commit_sha: git.head } });
    const paths = result.scaffold!.paths;
    expect(paths).toEqual([
      "docs/2026/04-сентябрь/14-09-2026-09-25-browser-draft/14-09-1-club-2026-09-25.md",
      "docs/2026/04-сентябрь/14-09-2026-09-25-browser-draft/14-09-4-telegram-2026-09-25.md",
    ]);
    expect(git.authorizePaths).toHaveBeenCalledWith([ALLOCATOR_LOG_PATH, ...paths]);
    expect(git.entries().map(value => value.post_number)).toEqual([232, 234]);
    expect(paths.every(path => git.files()[path].includes('status: "draft"'))).toBe(true);
    expect(git.files()[paths[1]]).toContain('source_post: "14-09-1-club-2026-09-25.md"');
    expect(git.calls.filter(call => call.method === "PATCH")).toHaveLength(1);
    expect(git.calls.find(call => call.method === "POST" && call.path === "/git/trees")!.body.tree).toHaveLength(3);
  });

  it("fills a browser scaffold through live SHA reads while the search index remains empty", async () => {
    const git = scaffoldRepository();
    const result = await git.scaffold(scaffoldInput);
    const filename = result.scaffold!.paths[0];
    expect(result.next_action).toContain("include_sha:true");
    queryQueue.push([{ installation_id: 42, github_username: "TserenTserenov" }]);
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith("/access_tokens") ? responseJson({ token: "fake-token" }) : git.request(input, init));
    const live = await personalGetDocumentWithSha(ENV_WITH_APP, allocatorContext, filename, knowledgeIndexTarget.source);
    expect(live?.kind).toBe("document");
    if (live?.kind !== "document") throw new Error("Expected live GitHub document");
    expect(sqlCalls).toHaveLength(1); // Installation metadata only; no knowledge.documents query.
    expect((sqlCalls[0][0] as TemplateStringsArray).join(" ")).toContain("installation_id");
    const edited = live.content + "\nГотовый текст автора.\n";
    const saved = await writeToGitHub(ENV, allocatorContext, knowledgeIndexTarget.source, filename, edited, "fill draft", {
      getInstallationToken: async () => "fake-token", fetch: git.request,
    }, live.sha);
    expect(saved.success).toBe(true);
    expect(git.files()[filename]).toBe(edited);
    expect(git.entries()).toHaveLength(1);
  });

  it.each([undefined, OTHER_DRAFT_ID])("refuses scaffold after a legacy writer occupies a reserved number (owner %s)", async owner => {
    const git = scaffoldRepository({ [ALLOCATOR_LOG_PATH]: log(entry(232)) });
    expect(await git.allocate()).toMatchObject({ success: true, post_number: 233 });
    const reservedLog = git.files()[ALLOCATOR_LOG_PATH];
    git.externalWrite(POST_PATH, post(233, owner));
    const before = git.files();
    const callCount = git.calls.length;
    expect(await git.scaffold(scaffoldInput)).toMatchObject({ success: false, reason: "post_number_ownership_conflict" });
    expect(git.files()).toEqual(before);
    expect(git.files()[ALLOCATOR_LOG_PATH]).toBe(reservedLog);
    expect(git.calls.slice(callCount).some(call => call.path !== "/graphql" && call.method !== "GET")).toBe(false);
    expect(git.authorizePaths).not.toHaveBeenCalled();
  });

  it("refuses scaffold on CAS retry after a legacy writer occupies its reserved number", async () => {
    const git = scaffoldRepository({ [ALLOCATOR_LOG_PATH]: log(entry(232)) });
    expect(await git.allocate()).toMatchObject({ success: true, post_number: 233 });
    const reservedLog = git.files()[ALLOCATOR_LOG_PATH];
    let afterLegacy!: Record<string, string>;
    git.beforePatch = () => {
      git.beforePatch = undefined;
      git.externalWrite(POST_PATH, post(233));
      afterLegacy = git.files();
    };
    const callCount = git.calls.length;
    expect(await git.scaffold(scaffoldInput)).toMatchObject({ success: false, reason: "post_number_ownership_conflict" });
    const calls = git.calls.slice(callCount);
    const rejectedPatch = calls.findIndex(call => call.method === "PATCH");
    expect(rejectedPatch).toBeGreaterThan(0);
    expect(calls.filter(call => call.path === "/git/ref/heads/main")).toHaveLength(2);
    expect(calls.slice(rejectedPatch + 1).some(call => call.path !== "/graphql" && call.method !== "GET")).toBe(false);
    expect(git.files()).toEqual(afterLegacy);
    expect(git.files()[ALLOCATOR_LOG_PATH]).toBe(reservedLog);
    expect(Object.keys(git.files()).filter(path => path.includes("browser-draft"))).toEqual([]);
  });

  it("materializes a previous reservation without adding a second log entry", async () => {
    const initialLog = log(entry(233, DRAFT_ID));
    const git = scaffoldRepository({ [ALLOCATOR_LOG_PATH]: initialLog });
    expect(await git.scaffold(scaffoldInput)).toMatchObject({ success: true, post_number: 233, reused: true, scaffold: { status: "created" } });
    expect(git.files()[ALLOCATOR_LOG_PATH]).toBe(initialLog);
    expect(git.entries()).toHaveLength(1);
    expect(git.authorizePaths.mock.calls[0][0]).not.toContain(ALLOCATOR_LOG_PATH);
  });

  it("replays after a lost PATCH response without overwriting edited content or appending a reservation", async () => {
    const git = scaffoldRepository();
    git.loseNextPatchResponse = true;
    expect(await git.scaffold(scaffoldInput)).toMatchObject({ success: false, reason: "github_error" });
    const paths = Object.keys(git.files()).filter(path => path.includes("browser-draft")).sort();
    expect(paths).toHaveLength(2);
    const club = paths.find(path => path.includes("-1-club-"))!;
    const edited = git.files()[club].replace('status: "draft"', 'status: "ready"') + "\nАвторский текст.\n";
    git.externalWrite(club, edited);
    const mutations = git.calls.filter(call => call.path !== "/graphql" && call.method !== "GET").length;
    const replay = await git.scaffold(scaffoldInput);
    expect(replay).toMatchObject({ success: true, reused: true, scaffold: { status: "existing", paths } });
    expect(git.files()[club]).toBe(edited);
    expect(git.entries()).toHaveLength(1);
    expect(git.calls.filter(call => call.path !== "/graphql" && call.method !== "GET")).toHaveLength(mutations);
  });

  it.each([
    { title: "Другой заголовок" }, { slug: "different-draft" }, { date: "2026-09-26" },
    { channels: ["club"] }, { audience: "advanced" }, { content_plan: "changed" }, { related_wp: 560 },
  ])("rejects changed scaffold parameters on replay: %j", async changes => {
    const git = scaffoldRepository();
    await git.scaffold(scaffoldInput);
    const head = git.head;
    expect(await git.scaffold({ ...scaffoldInput, ...changes })).toMatchObject({ success: false, reason: "scaffold_conflict" });
    expect(git.head).toBe(head);
    expect(git.entries()).toHaveLength(1);
  });

  it.each([0, 1])("refuses to silently recreate a missing channel file on replay (index %s)", async index => {
    const git = scaffoldRepository();
    const first = await git.scaffold(scaffoldInput);
    git.externalDelete(first.scaffold!.paths[index]);
    const head = git.head;
    expect(await git.scaffold(scaffoldInput)).toMatchObject({ success: false, reason: "scaffold_conflict" });
    expect(git.head).toBe(head);
    expect(git.files()[first.scaffold!.paths[index]]).toBeUndefined();
  });

  it("leaves both log and files unpublished when the branch refuses the atomic update", async () => {
    const git = scaffoldRepository();
    const files = git.files();
    git.patchStatus = 403;
    expect(await git.scaffold(scaffoldInput)).toMatchObject({ success: false, reason: "github_error" });
    expect(git.files()).toEqual(files);
  });

  it("does not create any Git objects when path scope authorization denies a channel", async () => {
    const git = scaffoldRepository();
    git.authorizePaths.mockRejectedValue(new Error("scope denied: path_not_allowed"));
    expect(await git.scaffold(scaffoldInput)).toMatchObject({ success: false });
    expect(git.authorizePaths).toHaveBeenCalledTimes(1);
    expect(git.calls.some(call => call.path !== "/graphql" && call.method !== "GET")).toBe(false);
  });

  it("requires a path authorization callback before accessing GitHub for a scaffold", async () => {
    const fetch = vi.fn();
    expect(await createPersonalPost(ENV, allocatorContext, {
      source: knowledgeIndexTarget.source, draftId: DRAFT_ID, artifactType: "post", scaffold: scaffoldInput,
    }, { fetch })).toMatchObject({ success: false, reason: "path_authorization_required" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("fails without allocating when the shared convention is missing or unsupported", async () => {
    const fixtures: Array<Record<string, string>> = [{}, { [POST_CONVENTION_PATH]: JSON.stringify({ ...POST_CONVENTION_FIXTURE, version: 2 }) }];
    for (const files of fixtures) {
      const git = new FakeGitHub(files);
      expect(await git.scaffold(scaffoldInput)).toMatchObject({ success: false, reason: "invalid_post_convention" });
      expect(git.entries()).toEqual([]);
      expect(git.calls.some(call => call.path !== "/graphql" && call.method !== "GET")).toBe(false);
    }
  });

  it.each([
    "{channel_number}-{channel}-{date}-{sequence}-{month}.md",
    "{sequence}-{month}-0{channel_number}-{channel}-{date}.md",
  ])("rejects a channel template that the version 1 allocator cannot discover (%s)", async channel_file => {
    const changed = { ...POST_CONVENTION_FIXTURE, templates: { ...POST_CONVENTION_FIXTURE.templates, channel_file } };
    const git = scaffoldRepository({ [POST_CONVENTION_PATH]: JSON.stringify(changed) });
    expect(await git.scaffold(scaffoldInput)).toMatchObject({ success: false, reason: "invalid_post_convention" });
    expect(git.entries()).toEqual([]);
    expect(git.calls.some(call => call.path !== "/graphql" && call.method !== "GET")).toBe(false);
  });

  it("replans names and numbers when concurrent browser drafts race on the branch", async () => {
    const git = scaffoldRepository();
    const results = await Promise.all([
      git.scaffold(scaffoldInput, DRAFT_ID),
      git.scaffold({ ...scaffoldInput, slug: "second-draft" }, OTHER_DRAFT_ID),
    ]);
    expect(results.every(result => result.success)).toBe(true);
    expect(results.map(result => result.post_number).sort()).toEqual([1, 2]);
    const paths = results.flatMap(result => result.scaffold!.paths);
    expect(new Set(paths).size).toBe(4);
    expect(paths.every(path => !!git.files()[path])).toBe(true);
    expect(git.entries()).toHaveLength(2);
    expect(git.authorizePaths).toHaveBeenCalledTimes(3);
  });

  it("creates only one scaffold for concurrent requests with the same UUID", async () => {
    const git = scaffoldRepository();
    const [first, second] = await Promise.all([git.scaffold(scaffoldInput), git.scaffold(scaffoldInput)]);
    expect(first.success && second.success).toBe(true);
    expect(first.post_number).toBe(second.post_number);
    expect(first.scaffold!.paths).toEqual(second.scaffold!.paths);
    expect(git.entries()).toHaveLength(1);
  });

  it("reports no_installation without any repository request", async () => {
    const fetch = vi.fn();
    expect(await allocatePostNumber(ENV, allocatorContext, knowledgeIndexTarget.source, DRAFT_ID, "post", {
      getInstallationToken: vi.fn().mockResolvedValue(null), fetch,
    })).toMatchObject({ success: false, reason: "no_installation" });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("writeToGitHub — optimistic concurrency (WP-7 Ф96, ported from personal-knowledge-mcp)", () => {
  const VALID_SHA = "a".repeat(40);

  it("proceeds to PUT when expectedSha matches the current GitHub sha", async () => {
    const calls = queuedFetch([
      ...installationTokenResponses(),
      responseJson({ sha: VALID_SHA, content: "", encoding: "base64" }), // existing-content GET
      responseJson({ content: { sha: "b".repeat(40), html_url: "https://github.com/x" } }), // PUT
    ]);
    const result = await writeToGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", "updated", "update", {}, VALID_SHA);
    expect(result.success).toBe(true);
    expect(calls.filter(c => c.method === "PUT")).toHaveLength(1);
  });

  it("refuses a stale expectedSha before issuing any PUT", async () => {
    const calls = queuedFetch([
      ...installationTokenResponses(),
      responseJson({ sha: VALID_SHA, content: "", encoding: "base64" }), // GitHub's current sha differs from the caller's stale read
    ]);
    const result = await writeToGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", "edited from stale read", "update", {}, "c".repeat(40));
    expect(result.success).toBe(false);
    expect(result.reason).toBe("version_mismatch");
    expect(result.current_sha).toBe(VALID_SHA);
    expect(calls.some(c => c.method === "PUT")).toBe(false);
  });

  it("refuses to overwrite an existing file when expectedSha is omitted (WP-7 Ф99)", async () => {
    const calls = queuedFetch([
      ...installationTokenResponses(),
      responseJson({ sha: VALID_SHA, content: "", encoding: "base64" }), // existence check finds a current file
    ]);
    const result = await writeToGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", "updated", "update");
    expect(result.success).toBe(false);
    expect(result.reason).toBe("sha_required");
    expect(result.current_sha).toBe(VALID_SHA);
    expect(calls.some(c => c.method === "PUT")).toBe(false);
  });

  it("normalizes a GitHub 409 on PUT to version_mismatch instead of a generic error", async () => {
    queuedFetch([
      ...installationTokenResponses(),
      responseJson({ sha: VALID_SHA, content: "", encoding: "base64" }),
      responseJson({ message: "sha does not match" }, 409), // pre-check passed, then the PUT itself races and loses
    ]);
    const result = await writeToGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", "racing write", "update", {}, VALID_SHA);
    expect(result.success).toBe(false);
    expect(result.reason).toBe("version_mismatch");
  });
});

// WP-7 Ф204: append moves the read-modify-write step onto the server. Each call exercises
// personalGetDocumentLive (installation token + content GET) followed by writeToGitHub
// (its own installation token + existence-check GET + PUT) — getInstallationToken is not
// cached across the two, so every scenario below queues installationTokenResponses() twice.
describe("appendToGitHub (WP-7 Ф204)", () => {
  const OLD_SHA = "a".repeat(40);
  const NEW_SHA = "b".repeat(40);
  const liveContentResponse = (content: string, sha = OLD_SHA) =>
    responseJson({ sha, content: btoa(unescape(encodeURIComponent(content))), encoding: "base64" });
  const putResponse = (sha = NEW_SHA) => responseJson({ content: { sha, html_url: "https://github.com/x" } });

  it("rejects an empty or whitespace-only fragment before any network call", async () => {
    const calls = queuedFetch([]);
    const result = await appendToGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", "   ", "append", OLD_SHA);
    expect(result.success).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("rejects a malformed expected_sha before any network call", async () => {
    const calls = queuedFetch([]);
    const result = await appendToGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", "new line", "append", "not-a-sha");
    expect(result.success).toBe(false);
    expect(result.reason).toBe("invalid_expected_sha");
    expect(calls).toHaveLength(0);
  });

  it("appends with exactly one line break at the seam and writes the whole resulting file", async () => {
    const calls = queuedFetch([
      ...installationTokenResponses(),
      liveContentResponse("line one"),
      ...installationTokenResponses(),
      responseJson({ sha: OLD_SHA, content: "", encoding: "base64" }), // writeToGitHub's own existence check
      putResponse(),
    ]);
    const result = await appendToGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", "line two", "append entry", OLD_SHA);
    expect(result.success).toBe(true);
    expect(result.sha).toBe(NEW_SHA);
    expect(result.retried).toBe(0);
    const put = calls.find(c => c.method === "PUT");
    const body = JSON.parse(put!.body!) as { content: string };
    expect(decodeURIComponent(escape(atob(body.content)))).toBe("line one\nline two");
  });

  it("does not double a trailing newline already present on the old content", async () => {
    queuedFetch([
      ...installationTokenResponses(),
      liveContentResponse("line one\n\n\n"),
      ...installationTokenResponses(),
      responseJson({ sha: OLD_SHA, content: "", encoding: "base64" }),
      putResponse(),
    ]);
    const result = await appendToGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", "\n\nline two", "append", OLD_SHA);
    expect(joinAppendedContent("line one\n\n\n", "\n\nline two")).toBe("line one\nline two");
    expect(result.success).toBe(true);
  });

  it("joins with the file's own CRLF style, not a hardcoded LF", () => {
    expect(joinAppendedContent("line one\r\nline two\r\n", "line three")).toBe("line one\r\nline two\r\nline three");
  });

  it("appends as-is to an empty file (nothing to normalize a seam against)", () => {
    expect(joinAppendedContent("", "first line")).toBe("first line");
  });

  it("appends as-is when the old content is nothing but line breaks (Codex cold review, round 12)", () => {
    // Before the fix, "\n\n" + "x" produced "\nx" — a stray leading blank line with no real
    // content before it to have a seam against.
    expect(joinAppendedContent("\n\n", "x")).toBe("x");
    expect(joinAppendedContent("\r\n\r\n", "x")).toBe("x");
  });

  it("picks the predominant EOL style, not CRLF for a single stray occurrence", () => {
    expect(joinAppendedContent("a\nb\nc\r\nd\n", "e")).toBe("a\nb\nc\r\nd\ne");
  });

  it("preserves a plain space or tab as real old content, not treated as empty (Codex cold review, round 13)", () => {
    // `trim()` would have called " " or "\t" empty and silently dropped it in favor of the
    // fragment alone — the earlier version of this check used trim(), not a newline-only test.
    expect(joinAppendedContent(" ", "x")).toBe(" \nx");
    expect(joinAppendedContent("\t", "x")).toBe("\t\nx");
  });

  it("refuses a file that does not exist — append never creates one", async () => {
    const calls = queuedFetch([
      ...installationTokenResponses(),
      responseJson({ message: "Not Found" }, 404),
    ]);
    const result = await appendToGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/new.md", "first line", "append", OLD_SHA);
    expect(result.success).toBe(false);
    expect(result.reason).toBe("invalid_expected_sha");
    expect(calls.some(c => c.method === "PUT")).toBe(false);
  });

  it("refuses a stale expected_sha without attempting a write when on_conflict is 'fail' (default)", async () => {
    const calls = queuedFetch([
      ...installationTokenResponses(),
      liveContentResponse("someone else's newer content", NEW_SHA),
    ]);
    const result = await appendToGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", "my line", "append", OLD_SHA);
    expect(result.success).toBe(false);
    expect(result.reason).toBe("version_mismatch");
    expect(result.current_sha).toBe(NEW_SHA);
    expect(calls.some(c => c.method === "PUT")).toBe(false);
  });

  it("appends onto whatever is current when on_conflict is 'retry', even if expected_sha was already stale", async () => {
    queuedFetch([
      ...installationTokenResponses(),
      liveContentResponse("someone else's newer content", NEW_SHA),
      ...installationTokenResponses(),
      responseJson({ sha: NEW_SHA, content: "", encoding: "base64" }),
      putResponse("c".repeat(40)),
    ]);
    const result = await appendToGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", "my line", "append", OLD_SHA, { onConflict: "retry" });
    expect(result.success).toBe(true);
    expect(result.retried).toBe(0);
  });

  it("retries once after a race between its own GET and PUT, then succeeds", async () => {
    queuedFetch([
      ...installationTokenResponses(),
      liveContentResponse("line one", OLD_SHA),
      ...installationTokenResponses(),
      responseJson({ sha: OLD_SHA, content: "", encoding: "base64" }),
      responseJson({ message: "sha does not match" }, 409), // another writer landed between our GET and PUT
      ...installationTokenResponses(),
      liveContentResponse("line one\nsomeone else's line", NEW_SHA), // re-read picks up their change
      ...installationTokenResponses(),
      responseJson({ sha: NEW_SHA, content: "", encoding: "base64" }),
      putResponse("c".repeat(40)),
    ]);
    const result = await appendToGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", "our line", "append", OLD_SHA, { onConflict: "retry" });
    expect(result.success).toBe(true);
    expect(result.retried).toBe(1);
  });

  it("gives up after 3 attempts and reports the last version_mismatch, not a generic error", async () => {
    const oneRacedAttempt = () => [
      ...installationTokenResponses(),
      liveContentResponse("content", OLD_SHA),
      ...installationTokenResponses(),
      responseJson({ sha: OLD_SHA, content: "", encoding: "base64" }),
      responseJson({ message: "sha does not match" }, 409),
    ];
    queuedFetch([...oneRacedAttempt(), ...oneRacedAttempt(), ...oneRacedAttempt()]);
    const result = await appendToGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", "our line", "append", OLD_SHA, { onConflict: "retry" });
    expect(result.success).toBe(false);
    expect(result.reason).toBe("version_mismatch");
    expect(result.retried).toBe(2);
  });

  it("replays a prior commit by operation_id instead of appending the fragment again", async () => {
    queryQueue.push([{ installation_id: 42, github_username: "TserenTserenov" }]);
    const calls = queuedFetch([
      responseJson({ token: "installation-token" }), // personalGetDocumentHistory's own token
      responseJson([
        { sha: "d".repeat(40), commit: { message: `append entry [op:retry-123]`, author: { date: null, name: null } } },
      ]),
    ]);
    const result = await appendToGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", "my line", "append entry", OLD_SHA, { operationId: "retry-123" });
    expect(result).toMatchObject({ success: true, sha: "d".repeat(40), idempotent_replay: true });
    expect(calls).toHaveLength(2); // history only — no GET-content, no PUT
  });

  it("tags the commit message with operation_id so a later retry can find it", async () => {
    queryQueue.push([{ installation_id: 42, github_username: "TserenTserenov" }]); // personalGetDocumentHistory
    const calls = queuedFetch([
      responseJson({ token: "installation-token" }),
      responseJson([]), // no prior commit carries this operation_id yet
      ...installationTokenResponses(),
      liveContentResponse("line one"),
      ...installationTokenResponses(),
      responseJson({ sha: OLD_SHA, content: "", encoding: "base64" }),
      putResponse(),
    ]);
    await appendToGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", "line two", "append entry", OLD_SHA, { operationId: "fresh-456" });
    const put = calls.find(c => c.method === "PUT");
    const body = JSON.parse(put!.body!) as { message: string };
    expect(body.message).toBe("append entry [op:fresh-456]");
  });

  it("still appends when the history lookup itself fails, rather than blocking the write", async () => {
    queryQueue.push([{ installation_id: 42, github_username: "TserenTserenov" }]); // personalGetDocumentHistory
    queuedFetch([
      responseJson({ token: "installation-token" }),
      responseJson({ message: "rate limited" }, 403), // history lookup fails
      ...installationTokenResponses(),
      liveContentResponse("line one"),
      ...installationTokenResponses(),
      responseJson({ sha: OLD_SHA, content: "", encoding: "base64" }),
      putResponse(),
    ]);
    const result = await appendToGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", "line two", "append", OLD_SHA, { operationId: "op-x" });
    expect(result.success).toBe(true);
    expect(result.idempotent_replay).toBeUndefined();
  });

  it("does not retry a race at the PUT step when on_conflict is 'fail' (default)", async () => {
    const calls = queuedFetch([
      ...installationTokenResponses(),
      liveContentResponse("line one", OLD_SHA), // matches expected_sha — no stale-read refusal
      ...installationTokenResponses(),
      responseJson({ sha: OLD_SHA, content: "", encoding: "base64" }),
      responseJson({ message: "sha does not match" }, 409), // another writer landed between our GET and PUT
    ]);
    const result = await appendToGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", "line two", "append", OLD_SHA);
    expect(result.success).toBe(false);
    expect(result.reason).toBe("version_mismatch");
    expect(calls.filter(c => c.method === "PUT")).toHaveLength(1); // no second attempt
  });
});

// WP-7 Ф204, step 3: the riskiest of the three — a replace can silently land on the wrong
// text if the match isn't unique. Exact substring match only (no fuzzy/whitespace-normalized
// matching, a documented simplification — see the function's own doc comment).
describe("strReplaceInGitHub (WP-7 Ф204)", () => {
  const OLD_SHA = "a".repeat(40);
  const NEW_SHA = "b".repeat(40);
  const liveContentResponse = (content: string, sha = OLD_SHA) =>
    responseJson({ sha, content: btoa(unescape(encodeURIComponent(content))), encoding: "base64" });
  const putResponse = (sha = NEW_SHA) => responseJson({ content: { sha, html_url: "https://github.com/x" } });

  it("rejects an empty old_string before any network call", async () => {
    const calls = queuedFetch([]);
    const result = await strReplaceInGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", "", "x", "replace", OLD_SHA);
    expect(result.success).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("rejects old_string === new_string before any network call (nothing to replace)", async () => {
    const calls = queuedFetch([]);
    const result = await strReplaceInGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", "same", "same", "replace", OLD_SHA);
    expect(result.success).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("rejects a malformed expected_sha before any network call", async () => {
    const calls = queuedFetch([]);
    const result = await strReplaceInGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", "old", "new", "replace", "not-a-sha");
    expect(result.success).toBe(false);
    expect(result.reason).toBe("invalid_expected_sha");
    expect(calls).toHaveLength(0);
  });

  it("replaces the one exact occurrence and writes the whole resulting file", async () => {
    const calls = queuedFetch([
      ...installationTokenResponses(),
      liveContentResponse("line one\nold text\nline three"),
      ...installationTokenResponses(),
      responseJson({ sha: OLD_SHA, content: "", encoding: "base64" }),
      putResponse(),
    ]);
    const result = await strReplaceInGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", "old text", "new text", "replace", OLD_SHA);
    expect(result.success).toBe(true);
    expect(result.sha).toBe(NEW_SHA);
    expect(result.retried).toBe(0);
    const put = calls.find(c => c.method === "PUT");
    const body = JSON.parse(put!.body!) as { content: string };
    expect(decodeURIComponent(escape(atob(body.content)))).toBe("line one\nnew text\nline three");
  });

  it("reports fragment_not_found instead of guessing, with no write attempted", async () => {
    const calls = queuedFetch([
      ...installationTokenResponses(),
      liveContentResponse("line one\nline two"),
    ]);
    const result = await strReplaceInGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", "not present", "x", "replace", OLD_SHA);
    expect(result.success).toBe(false);
    expect(result.reason).toBe("fragment_not_found");
    expect(calls.some(c => c.method === "PUT")).toBe(false);
  });

  it("reports fragment_ambiguous with every match's line number, with no write attempted", async () => {
    const calls = queuedFetch([
      ...installationTokenResponses(),
      liveContentResponse("dup\nline two\ndup\nline four\ndup"),
    ]);
    const result = await strReplaceInGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", "dup", "x", "replace", OLD_SHA);
    expect(result.success).toBe(false);
    expect(result.reason).toBe("fragment_ambiguous");
    expect(result.matching_lines).toEqual([1, 3, 5]);
    expect(calls.some(c => c.method === "PUT")).toBe(false);
  });

  it("reports fragment_ambiguous for a self-overlapping old_string, not a false single match (Codex cold review, round 15, Critical)", async () => {
    // "aba" occurs at offset 0 AND offset 2 of "ababa" — these overlap (share the middle "a"),
    // but both are real matches. A non-overlapping scanner finds only the first and would have
    // let this through as "exactly one occurrence", replacing an ambiguous fragment silently.
    const calls = queuedFetch([
      ...installationTokenResponses(),
      liveContentResponse("ababa"),
    ]);
    const result = await strReplaceInGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", "aba", "X", "replace", OLD_SHA);
    expect(result.success).toBe(false);
    expect(result.reason).toBe("fragment_ambiguous");
    expect(result.matching_lines).toEqual([1, 1]); // both matches fall on the same (only) line — expected, not a bug
    expect(calls.some(c => c.method === "PUT")).toBe(false);
  });

  it("still finds the single match correctly when old_string has no self-overlap potential", async () => {
    // Guards the fix above from overcorrecting: "aa" inside "xaax" is one real match, not
    // artificially inflated by the overlap-aware scan.
    const calls = queuedFetch([
      ...installationTokenResponses(),
      liveContentResponse("xaax"),
      ...installationTokenResponses(),
      responseJson({ sha: OLD_SHA, content: "", encoding: "base64" }),
      putResponse(),
    ]);
    const result = await strReplaceInGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", "aa", "Y", "replace", OLD_SHA);
    expect(result.success).toBe(true);
  });

  it("refuses a file that does not exist — str_replace never creates one", async () => {
    const calls = queuedFetch([
      ...installationTokenResponses(),
      responseJson({ message: "Not Found" }, 404),
    ]);
    const result = await strReplaceInGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/new.md", "old", "new", "replace", OLD_SHA);
    expect(result.success).toBe(false);
    expect(result.reason).toBe("invalid_expected_sha");
    expect(calls.some(c => c.method === "PUT")).toBe(false);
  });

  it("refuses a stale expected_sha without attempting a write when on_conflict is 'fail' (default)", async () => {
    const calls = queuedFetch([
      ...installationTokenResponses(),
      liveContentResponse("old text here", NEW_SHA),
    ]);
    const result = await strReplaceInGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", "old text", "new text", "replace", OLD_SHA);
    expect(result.success).toBe(false);
    expect(result.reason).toBe("version_mismatch");
    expect(result.current_sha).toBe(NEW_SHA);
    expect(calls.some(c => c.method === "PUT")).toBe(false);
  });

  it("dry_run reports the match without writing, and never retries", async () => {
    const calls = queuedFetch([
      ...installationTokenResponses(),
      liveContentResponse("line one\nold text\nline three"),
    ]);
    const result = await strReplaceInGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", "old text", "new text", "replace", OLD_SHA, { dryRun: true, onConflict: "retry" });
    expect(result).toMatchObject({ success: true, dry_run: true, matching_lines: [2] });
    expect(calls.some(c => c.method === "PUT")).toBe(false);
  });

  it("retries once after a race between its own GET and PUT, re-verifying uniqueness each time", async () => {
    queuedFetch([
      ...installationTokenResponses(),
      liveContentResponse("old text here", OLD_SHA),
      ...installationTokenResponses(),
      responseJson({ sha: OLD_SHA, content: "", encoding: "base64" }),
      responseJson({ message: "sha does not match" }, 409), // another writer landed between our GET and PUT
      ...installationTokenResponses(),
      liveContentResponse("old text here, now with more context", NEW_SHA), // their edit, but our match still unique
      ...installationTokenResponses(),
      responseJson({ sha: NEW_SHA, content: "", encoding: "base64" }),
      putResponse("c".repeat(40)),
    ]);
    const result = await strReplaceInGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", "old text", "new text", "replace", OLD_SHA, { onConflict: "retry" });
    expect(result.success).toBe(true);
    expect(result.retried).toBe(1);
  });

  it("stops retrying the moment the precondition breaks, instead of blindly reapplying the edit", async () => {
    queuedFetch([
      ...installationTokenResponses(),
      liveContentResponse("old text here", OLD_SHA),
      ...installationTokenResponses(),
      responseJson({ sha: OLD_SHA, content: "", encoding: "base64" }),
      responseJson({ message: "sha does not match" }, 409),
      ...installationTokenResponses(),
      // Someone else's edit duplicated the matched text — retrying blindly here would risk
      // replacing the wrong copy; this must report fragment_ambiguous, not try a third GET.
      liveContentResponse("old text here\nold text here", NEW_SHA),
    ]);
    const result = await strReplaceInGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", "old text here", "new text", "replace", OLD_SHA, { onConflict: "retry" });
    expect(result.success).toBe(false);
    expect(result.reason).toBe("fragment_ambiguous");
  });

  it("does not retry a race at the PUT step when on_conflict is 'fail' (default)", async () => {
    const calls = queuedFetch([
      ...installationTokenResponses(),
      liveContentResponse("old text here", OLD_SHA),
      ...installationTokenResponses(),
      responseJson({ sha: OLD_SHA, content: "", encoding: "base64" }),
      responseJson({ message: "sha does not match" }, 409),
    ]);
    const result = await strReplaceInGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", "old text", "new text", "replace", OLD_SHA);
    expect(result.success).toBe(false);
    expect(result.reason).toBe("version_mismatch");
    expect(calls.filter(c => c.method === "PUT")).toHaveLength(1);
  });

  it("replays a prior commit by operation_id instead of applying the replace again", async () => {
    queryQueue.push([{ installation_id: 42, github_username: "TserenTserenov" }]);
    const calls = queuedFetch([
      responseJson({ token: "installation-token" }),
      responseJson([
        { sha: "d".repeat(40), commit: { message: "replace entry [op:retry-789]", author: { date: null, name: null } } },
      ]),
    ]);
    const result = await strReplaceInGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", "old", "new", "replace entry", OLD_SHA, { operationId: "retry-789" });
    expect(result).toMatchObject({ success: true, sha: "d".repeat(40), idempotent_replay: true });
    expect(calls).toHaveLength(2); // history only — no GET-content, no PUT
  });

  it("does not consult operation_id history for a dry_run", async () => {
    const calls = queuedFetch([
      ...installationTokenResponses(),
      liveContentResponse("old text here"),
    ]);
    const result = await strReplaceInGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", "old text", "new text", "replace", OLD_SHA, { dryRun: true, operationId: "op-1" });
    expect(result).toMatchObject({ success: true, dry_run: true });
    expect(calls).toHaveLength(2); // installation token + content GET only, no history lookup
  });

  it("works on a live read the same way as indexed (there is no indexed path for this layer)", async () => {
    queuedFetch([
      ...installationTokenResponses(),
      liveContentResponse("a\nold\nb"),
      ...installationTokenResponses(),
      responseJson({ sha: OLD_SHA, content: "", encoding: "base64" }),
      putResponse(),
    ]);
    const result = await strReplaceInGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", "old", "new", "replace", OLD_SHA);
    expect(result.success).toBe(true);
  });
});

// WP-7 Ф144, ported from personal-knowledge-mcp: a bare "indexing not confirmed
// yet" read as an open question to a weak tool-calling model (a LibreChat/
// DeepSeek session kept re-asking, hit a recursion limit). Pins the wording so
// a future edit can't silently reintroduce that ambiguity — the archived repo
// had this test, the canonical tree didn't.
describe("INDEXING_ASYNC_NOTICE wording (WP-7 Ф144)", () => {
  it("tells the caller no follow-up call is needed, not just that indexing is unconfirmed", () => {
    expect(INDEXING_ASYNC_NOTICE.status).toBe("async");
    expect(INDEXING_ASYNC_NOTICE.note).toContain("дальнейших действий не требуется");
    expect(INDEXING_ASYNC_NOTICE.note).not.toMatch(/^Запись подтверждена, но/);
  });
});

// getInstallationToken takes (env, userId, owner, repository) — every other test here injects a fixed-return mock
// via `installationTokenResponses()`'s queryQueue side effect and never inspects call
// arguments, so a caller silently passing the wrong value (e.g. owner where userId belongs)
// would pass every other test in this file. These two pin the contract directly.
describe("getInstallationToken call contract (WP-7 2026-08-31 pagination fix)", () => {
  it("rejects an organization installation on the legacy token path when team access is enabled", async () => {
    queryQueue.push([{ installation_id: 42, github_user_id: 99, github_username: "MimEcoSys" }]);
    const calls = queuedFetch([responseJson({ account: { id: 99, login: "MimEcoSys", type: "Organization" } })]);
    await expect(getInstallationToken({ ...ENV_WITH_APP, GITHUB_TEAM_REPOS_ENABLED: "true" },
      ctx().userId, "MimEcoSys", "editorial-lpf")).rejects.toMatchObject({ code: "github_organization_repository" });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain("/app/installations/42");
  });

  it.each([
    [undefined, "write"],
    ["read", "read"],
  ] as const)("narrows the token to one repository with contents access %s (WP-602 F18)", async (access, expected) => {
    queryQueue.push([{ installation_id: 42, github_username: "TserenTserenov" }]);
    const calls = queuedFetch([responseJson({ token: "installation-token" })]);
    const token = await getInstallationToken(ENV_WITH_APP, ctx().userId, "TserenTserenov", "DS-my-strategy", fetch, access);
    expect(token).toBe("installation-token");
    expect(calls[0].url).toBe("https://api.github.com/app/installations/42/access_tokens");
    expect(JSON.parse(calls[0].body ?? "{}")).toEqual({
      repositories: ["DS-my-strategy"],
      permissions: { contents: expected, metadata: "read" },
    });
  });

  it("writeToGitHub calls getInstallationToken with (env, userId, owner, repo)", async () => {
    const getInstallationToken = vi.fn().mockResolvedValue("ghs_test_token");
    const request = vi.fn()
      .mockResolvedValueOnce(responseJson({ message: "Not Found" }, 404)) // existence check: new file
      .mockResolvedValueOnce(responseJson({ content: { sha: "b".repeat(40), html_url: "https://github.com/x" } })); // PUT
    const result = await writeToGitHub(
      ENV, ctx(), "DS-my-strategy", "notes/idea.md", "hi", "msg",
      { getInstallationToken, fetch: request as unknown as typeof globalThis.fetch },
    );
    expect(result.success).toBe(true);
    expect(getInstallationToken).toHaveBeenCalledWith(ENV, ctx().userId, "TserenTserenov", "DS-my-strategy");
  });

  it("deleteFromGitHub calls getInstallationToken with (env, userId, owner, repo)", async () => {
    const getInstallationToken = vi.fn().mockResolvedValue("ghs_test_token");
    const request = vi.fn()
      .mockResolvedValueOnce(responseJson({ sha: "a".repeat(40), content: "", encoding: "base64" })) // GET existing
      .mockResolvedValueOnce(responseJson({})); // DELETE
    queryQueue.push([{ id: 17, index_generation: 3 }], [], [], []); // snapshot and fenced cleanup
    const result = await deleteFromGitHub(
      ENV, ctx(), "DS-my-strategy", "notes/idea.md", "msg",
      "a".repeat(40),
      { getInstallationToken, fetch: request as unknown as typeof globalThis.fetch },
    );
    expect(result.success).toBe(true);
    expect(getInstallationToken).toHaveBeenCalledWith(ENV, ctx().userId, "TserenTserenov", "DS-my-strategy");
  });
});

describe("choice of the GitHub installation by repository owner (WP-560)", () => {
  // Newest first, as the query returns them: the repository belongs to the older connection.
  const TWO_ACCOUNTS = [
    { installation_id: 7, github_user_id: 700, github_username: "second-account" },
    { installation_id: 42, github_user_id: 420, github_username: "tserentserenov" },
  ];
  const OTHER_ACCOUNT = [TWO_ACCOUNTS[0]];
  const SOURCE = "DS-my-strategy";
  const otherAccount = () => responseJson({ account: { id: 700, login: "second-account", type: "User" } });
  const notGranted = () => responseJson({ message: "not accessible to the parent installation" }, 422);

  it("uses the owner's installation, not the most recently updated one, ignoring login case", async () => {
    queryQueue.push(TWO_ACCOUNTS);
    const calls = queuedFetch([responseJson({ token: "installation-token" })]);
    expect(await getInstallationToken(ENV_WITH_APP, ctx().userId, "TserenTserenov", SOURCE)).toBe("installation-token");
    expect(calls.map(call => call.url)).toEqual(["https://api.github.com/app/installations/42/access_tokens"]);
  });

  it("verifies the chosen account, not the newest one, when team access is enabled", async () => {
    queryQueue.push(TWO_ACCOUNTS);
    const calls = queuedFetch([
      responseJson({ account: { id: 420, login: "TserenTserenov", type: "User" } }),
      responseJson({ token: "installation-token" }),
    ]);
    const token = await getInstallationToken({ ...ENV_WITH_APP, GITHUB_TEAM_REPOS_ENABLED: "true" },
      ctx().userId, "TserenTserenov", SOURCE);
    expect(token).toBe("installation-token");
    expect(calls[0].url).toBe("https://api.github.com/app/installations/42");
  });

  it("names another GitHub account after GitHub confirms its login, without asking for a token", async () => {
    queryQueue.push(OTHER_ACCOUNT);
    const calls = queuedFetch([otherAccount()]);
    await expect(personalGetDocumentLive(ENV_WITH_APP, ctx(), "note.md", SOURCE))
      .rejects.toMatchObject({ code: "github_account_mismatch", stage: "github_token" });
    expect(calls.map(call => call.url)).toEqual(["https://api.github.com/app/installations/7"]);
  });

  it.each([{}, { GITHUB_TEAM_REPOS_ENABLED: "true" }])("keeps a renamed account working while the stored login is old: %j", async flags => {
    queryQueue.push([{ installation_id: 42, github_user_id: 420, github_username: "old-login" }]);
    const renamed = () => responseJson({ account: { id: 420, login: "TserenTserenov", type: "User" } });
    const calls = queuedFetch([renamed(), ...("GITHUB_TEAM_REPOS_ENABLED" in flags ? [renamed()] : []), responseJson({ token: "installation-token" })]);
    expect(await getInstallationToken({ ...ENV_WITH_APP, ...flags }, ctx().userId, "TserenTserenov", SOURCE)).toBe("installation-token");
    expect(calls.at(-1)?.url).toBe("https://api.github.com/app/installations/42/access_tokens");
  });

  it("does not trust a login taken over by another account id", async () => {
    queryQueue.push([{ installation_id: 42, github_user_id: 420, github_username: "old-login" }]);
    queuedFetch([responseJson({ account: { id: 999, login: "TserenTserenov", type: "User" } })]);
    await expect(getInstallationToken(ENV_WITH_APP, ctx().userId, "TserenTserenov", SOURCE))
      .rejects.toMatchObject({ code: "github_account_mismatch" });
  });

  it("skips an uninstalled connection but does not call a GitHub outage another account", async () => {
    queryQueue.push(OTHER_ACCOUNT, OTHER_ACCOUNT);
    queuedFetch([responseJson({}, 404), responseJson({}, 503)]);
    const read = () => personalGetDocumentLive(ENV_WITH_APP, ctx(), "note.md", SOURCE);
    await expect(read()).rejects.toMatchObject({ code: "github_account_mismatch" });
    await expect(read()).rejects.toMatchObject({ code: "dependency_unavailable" });
  });

  it("treats a source without an owner as unconfirmed access", async () => {
    expect(await getInstallationToken(ENV_WITH_APP, ctx().userId, "", SOURCE)).toBeNull();
  });

  it("still reports no connection at all as a missing connection", async () => {
    queryQueue.push([]);
    await expect(personalGetDocumentLive(ENV_WITH_APP, ctx(), "note.md", SOURCE))
      .rejects.toMatchObject({ code: "github_not_connected" });
  });

  it("names a repository not granted to the App instead of a damaged response", async () => {
    queryQueue.push(TWO_ACCOUNTS);
    queuedFetch([notGranted()]);
    const failure = await personalGetDocumentLive(ENV_WITH_APP, ctx(), "note.md", SOURCE).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: "github_repository_not_granted", stage: "github_token", status: 422 });
    expect((failure as { toJSON(): unknown }).toJSON()).toMatchObject({ retryable: false, error_code: "auth" });
  });

  const SHA = "a".repeat(40);
  const operations = [
    ["write", () => writeToGitHub(ENV_WITH_APP, ctx(), SOURCE, "note.md", "text", "msg")],
    ["history", () => personalGetDocumentHistory(ENV_WITH_APP, ctx(), SOURCE, "note.md")],
    ["delete", () => {
      queryQueue.unshift([{ id: 17, index_generation: 3 }]); // source snapshot read before the token
      return deleteFromGitHub(ENV_WITH_APP, ctx(), SOURCE, "note.md", "msg", SHA);
    }],
  ] as const;

  it.each(operations)("%s returns the reason and touches no file when the account differs", async (_name, run) => {
    queryQueue.push(OTHER_ACCOUNT);
    const calls = queuedFetch([otherAccount()]);
    expect(await run()).toMatchObject({ success: false, reason: "github_account_mismatch",
      error: expect.stringContaining("другом аккаунте GitHub") });
    expect(calls).toHaveLength(1);
  });

  it.each(operations)("%s returns the reason when GitHub does not grant the repository", async (_name, run) => {
    queryQueue.push(TWO_ACCOUNTS);
    const calls = queuedFetch([notGranted()]);
    expect(await run()).toMatchObject({ success: false, reason: "github_repository_not_granted" });
    expect(calls).toHaveLength(1);
  });

  const TEAM_ENV = { ...ENV_WITH_APP, GITHUB_TEAM_REPOS_ENABLED: "true" };
  const ownerAccount = (type: string, id = 420) => responseJson({ account: { id, login: "TserenTserenov", type } });

  it("tells an organization repository apart from a missing connection and says how to open it", async () => {
    queryQueue.push(TWO_ACCOUNTS);
    const calls = queuedFetch([ownerAccount("Organization")]);
    const failure = await personalGetDocumentLive(TEAM_ENV, ctx(), "note.md", SOURCE).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: "github_organization_repository", stage: "github_token",
      message: expect.stringMatching(/организации.*github_connect.*personal_connect_source/) });
    expect((failure as { toJSON(): unknown }).toJSON()).toMatchObject({ retryable: false, error_code: "auth" });
    expect(calls.map(call => call.url)).toEqual(["https://api.github.com/app/installations/42"]);
  });

  it("refuses a write to an organization repository with the same reason and touches no file", async () => {
    queryQueue.push(TWO_ACCOUNTS);
    const calls = queuedFetch([ownerAccount("Organization")]);
    expect(await writeToGitHub(TEAM_ENV, ctx(), SOURCE, "note.md", "text", "msg"))
      .toMatchObject({ success: false, reason: "github_organization_repository" });
    expect(calls).toHaveLength(1);
  });

  it("does not call an account with another id or an unknown type an organization", async () => {
    queryQueue.push(TWO_ACCOUNTS, TWO_ACCOUNTS);
    queuedFetch([ownerAccount("Organization", 999), ownerAccount("Bot")]);
    const token = () => getInstallationToken(TEAM_ENV, ctx().userId, "TserenTserenov", SOURCE);
    expect(await token()).toBeNull();
    expect(await token()).toBeNull();
  });

  it("does not look at the account type while team access is off", async () => {
    queryQueue.push(TWO_ACCOUNTS);
    queuedFetch([responseJson({ token: "installation-token" })]);
    expect(await getInstallationToken(ENV_WITH_APP, ctx().userId, "TserenTserenov", SOURCE)).toBe("installation-token");
  });
});

describe("personalGetDocumentLive (WP-7 Ф96)", () => {
  it("returns content and sha from the same GitHub response", async () => {
    const original = "# Заголовок\n\nС юникодом.";
    const encoded = btoa(unescape(encodeURIComponent(original)));
    const sha = "d".repeat(40);
    queuedFetch([
      ...installationTokenResponses(),
      responseJson({ sha, content: encoded, encoding: "base64" }),
    ]);
    const doc = await personalGetDocumentLive(ENV_WITH_APP, ctx(), "notes/idea.md", "DS-my-strategy");
    expect(doc?.content).toBe(original);
    expect(doc?.sha).toBe(sha);
  });

  it("returns null for an unknown source without touching the network", async () => {
    queuedFetch([]);
    const doc = await personalGetDocumentLive(ENV_WITH_APP, ctx(), "notes/idea.md", "not-a-real-source");
    expect(doc).toBeNull();
  });

  it("returns null on a 404 from the Contents API", async () => {
    queuedFetch([...installationTokenResponses(), responseJson({ message: "Not Found" }, 404)]);
    const doc = await personalGetDocumentLive(ENV_WITH_APP, ctx(), "notes/missing.md", "DS-my-strategy");
    expect(doc).toBeNull();
  });

  it("reports a malformed GitHub response rather than an absent file", async () => {
    queuedFetch([...installationTokenResponses(), responseJson({ sha: "e".repeat(40) })]);
    await expect(personalGetDocumentLive(ENV_WITH_APP, ctx(), "notes/idea.md", "DS-my-strategy"))
      .rejects.toMatchObject({ code: "dependency_invalid_response", stage: "github_content" });
  });

  it("reads a file over 1 MB from the blob of the same sha (WP-560 Ф22)", async () => {
    const original = "# Большая карточка\n" + "строка\n".repeat(10);
    const sha = "b".repeat(40);
    const calls = queuedFetch([
      ...installationTokenResponses(),
      responseJson({ sha, content: "", encoding: "none" }),
      responseJson({ sha, content: btoa(unescape(encodeURIComponent(original))), encoding: "base64" }),
    ]);
    const doc = await personalGetDocumentLive(ENV_WITH_APP, ctx(), "inbox/WP-7/WP-7.md", "DS-my-strategy");
    expect(doc?.content).toBe(original);
    expect(doc?.sha).toBe(sha);
    expect(calls.at(-1)?.url).toBe(`https://api.github.com/repos/TserenTserenov/DS-my-strategy/git/blobs/${sha}`);
  });

  it("reports a malformed blob of a large file rather than an empty one", async () => {
    queuedFetch([
      ...installationTokenResponses(),
      responseJson({ sha: "c".repeat(40), content: "", encoding: "none" }),
      responseJson({ sha: "c".repeat(40), encoding: "none" }),
    ]);
    await expect(personalGetDocumentLive(ENV_WITH_APP, ctx(), "inbox/WP-7/WP-7.md", "DS-my-strategy"))
      .rejects.toMatchObject({ code: "dependency_invalid_response", stage: "github_content" });
  });

  it("adds ref as a query parameter to read a prior version (WP-7 Ф176)", async () => {
    const priorSha = "f".repeat(40);
    const calls = queuedFetch([
      ...installationTokenResponses(),
      responseJson({ sha: priorSha, content: btoa("old body"), encoding: "base64" }),
    ]);
    const doc = await personalGetDocumentLive(ENV_WITH_APP, ctx(), "notes/idea.md", "DS-my-strategy", priorSha);
    expect(doc?.sha).toBe(priorSha);
    expect(calls.at(-1)?.url).toBe(
      `https://api.github.com/repos/TserenTserenov/DS-my-strategy/contents/notes/idea.md?ref=${priorSha}`,
    );
  });

  it("omits the ref query parameter when ref is not passed", async () => {
    const calls = queuedFetch([
      ...installationTokenResponses(),
      responseJson({ sha: "a".repeat(40), content: btoa("body"), encoding: "base64" }),
    ]);
    await personalGetDocumentLive(ENV_WITH_APP, ctx(), "notes/idea.md", "DS-my-strategy");
    expect(calls.at(-1)?.url).toBe("https://api.github.com/repos/TserenTserenov/DS-my-strategy/contents/notes/idea.md");
  });
});

describe("personalGetDocumentHistory (WP-7 Ф176)", () => {
  it("lists commits for a path, most recent first, via GitHub's own history", async () => {
    const calls = queuedFetch([
      ...installationTokenResponses(),
      responseJson([
        { sha: "b".repeat(40), commit: { message: "update\n\nlonger body", author: { date: "2026-09-26T07:04:00Z", name: "Marfa" } } },
        { sha: "a".repeat(40), commit: { message: "create", author: { date: "2026-09-25T10:00:00Z", name: "Marfa" } } },
      ]),
    ]);
    const result = await personalGetDocumentHistory(ENV_WITH_APP, ctx(), "DS-my-strategy", "current/WeekPlan.md");
    expect(result).toEqual({
      success: true,
      entries: [
        { sha: "b".repeat(40), message: "update", date: "2026-09-26T07:04:00Z", author: "Marfa" },
        { sha: "a".repeat(40), message: "create", date: "2026-09-25T10:00:00Z", author: "Marfa" },
      ],
    });
    expect(calls.at(-1)?.url).toBe(githubCommitsApiUrl("TserenTserenov", "DS-my-strategy", "current/WeekPlan.md", 10));
  });

  it("caps an over-large limit to 30", async () => {
    const calls = queuedFetch([...installationTokenResponses(), responseJson([])]);
    await personalGetDocumentHistory(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", 999);
    expect(calls.at(-1)?.url).toContain("per_page=30");
  });

  // Cold-review finding: `Math.trunc(limit) || 10` treated an explicit 0 (or
  // anything truncating to 0) as "absent" via JS falsy-coercion and silently
  // returned the default 10 instead of the documented floor of 1.
  it.each([0, -5, 0.4])("floors a non-positive or sub-1 limit (%s) to 1, not the default", async limit => {
    const calls = queuedFetch([...installationTokenResponses(), responseJson([])]);
    await personalGetDocumentHistory(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", limit);
    expect(calls.at(-1)?.url).toContain("per_page=1");
  });

  it("returns an error for an unknown source without touching the network", async () => {
    queuedFetch([]);
    const result = await personalGetDocumentHistory(ENV_WITH_APP, ctx(), "not-a-real-source", "notes/idea.md");
    expect(result).toEqual({ success: false, error: "Unknown source: not-a-real-source" });
  });

  it("surfaces a GitHub error instead of throwing", async () => {
    queuedFetch([...installationTokenResponses(), responseJson({ message: "Not Found" }, 404)]);
    const result = await personalGetDocumentHistory(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/missing.md");
    expect(result.success).toBe(false);
    expect((result as { error: string }).error).toContain("404");
  });
});

describe("connectSource", () => {
  const INSTALL_ROW = { github_username: "TserenTserenov", repos: ["DS-my-strategy"] };
  const REPO_ID = "987654321012"; // beyond 2^31 on purpose — BIGINT stays a string end to end

  /** GitHub App token + GET /repos/{owner}/{repo} → { id }. `id: null` = identity unverifiable. */
  function githubIdentity(id: number | string | null, ok = true) {
    const fetchMock = vi.fn(async () => id === null && ok
      ? responseJson({})
      : responseJson(ok ? { id } : { message: "Not Found" }, ok ? 200 : 404));
    return {
      fetchMock,
      dependencies: { getInstallationToken: vi.fn().mockResolvedValue("ghs_test_token"), fetch: fetchMock as unknown as typeof globalThis.fetch },
    };
  }

  function sqlTextContaining(fragment: string): string | undefined {
    return sqlCalls.map(([t]) => (t as TemplateStringsArray).join(" "))
      .filter((s) => !isSearchListStatement(s)).find((s) => s.includes(fragment));
  }

  it("errors when the user has no GitHub App installation", async () => {
    queryQueue.push([]); // installRows empty
    const result = await connectSource(ENV, "user-1", "DS-my-strategy");
    expect(result.status).toBe("error");
    expect(result.error).toContain("GitHub App");
    expect(result.reindex_triggered).toBe(false);
  });

  it("errors when the source is not part of the installation", async () => {
    queryQueue.push([{ github_username: "TserenTserenov", repos: ["other-repo"] }]);
    const result = await connectSource(ENV, "user-1", "DS-my-strategy");
    expect(result.status).toBe("error");
    expect(result.error).toContain("не входит");
  });

  it.each([
    ["github_organization_repository", "принадлежит организации"],
    ["dependency_unavailable", "идентичность"],
  ] as const)("refuses to connect on %s, naming the reason only when the person can fix it", async (code, text) => {
    queryQueue.push([INSTALL_ROW]);
    const identity = githubIdentity(1);
    const result = await connectSource(ENV, "user-1", "DS-my-strategy", { ...identity.dependencies,
      getInstallationToken: vi.fn().mockRejectedValue(new ReadFailure(code, "github_token")) });
    expect(result).toMatchObject({ status: "error", reindex_triggered: false, error: expect.stringContaining(text) });
    expect(identity.fetchMock).not.toHaveBeenCalled();
    expect(sqlTextContaining("INSERT")).toBeUndefined();
  });

  // github-integration-service cf8c3cf: rows written before its sql.json() fix store repos
  // as a jsonb *string* scalar (postgres.js quirk with JSON.stringify(x)::jsonb) instead of
  // an array. A bare `as string[]` cast let a lookup miss crash on repos.join() — the same
  // class of bug already fixed in personal-knowledge-mcp's connectSource, this is its "faithful
  // port" (see file header), so it carries the same defect and the same fix.
  it("self-heals a legacy string-encoded repos column instead of crashing", async () => {
    queryQueue.push([{ github_username: "TserenTserenov", repos: '["DS-my-strategy","DS-other"]' }]);
    queryQueue.push([]); // currentRows — no existing row → newly_connected
    queryQueue.push([{ user_id: "user-1" }]); // INSERT ... DO NOTHING RETURNING → inserted

    const result = await connectSource(ENV, "user-1", "DS-my-strategy", githubIdentity(1).dependencies);

    expect(result.status).toBe("newly_connected");
    expect(result.error).toBeUndefined();
  });

  it("reports a clean error, not a crash, when repos is a non-JSON string", async () => {
    queryQueue.push([{ github_username: "TserenTserenov", repos: "not-json" }]);
    const result = await connectSource(ENV, "user-1", "DS-my-strategy");
    expect(result.status).toBe("error");
    expect(result.error).toContain("нет ни одного");
  });

  it("connects a new source, provisions bridge scopes; reindex trigger is the caller's job (index.ts, группа В)", async () => {
    queryQueue.push([INSTALL_ROW]); // installRows
    queryQueue.push([]); // currentRows — no existing row → newly_connected
    queryQueue.push([{ user_id: "user-1" }]); // INSERT ... DO NOTHING RETURNING → inserted
    queryQueue.push([]); // provisionBridgeScopes INSERT

    const result = await connectSource(
      { ...ENV, INDICATORS_DATABASE_URL: "postgres://fake-indicators" },
      "user-1",
      "DS-my-strategy",
      githubIdentity(REPO_ID).dependencies,
    );

    expect(result.status).toBe("newly_connected");
    expect(result.scope_provisioning).toBe("ok");
    // connectSource() itself never calls startReindexJob (circular-import boundary with
    // reindex.ts) — the caller in index.ts does that and overwrites these two fields.
    expect(result.reindex_triggered).toBe(false);
    expect(result.message).toContain("права на запись выданы");
    expect(sqlTextContaining("(user_id, source, github_owner, github_repo, source_type, active, github_repository_id)")).toContain("ON CONFLICT (user_id, source) DO NOTHING");
  });

  it("skips scope provisioning (not fails the connect) when INDICATORS_DATABASE_URL is absent", async () => {
    queryQueue.push([INSTALL_ROW]);
    queryQueue.push([{ id: 17, index_generation: 1, active: false, github_repository_id: REPO_ID, index_state: "ready" }]); // same identity, inactive → reactivate
    queryQueue.push([]); // UPDATE user_sources

    const result = await connectSource(ENV, "user-1", "DS-my-strategy", githubIdentity(Number(REPO_ID)).dependencies);

    expect(result.status).toBe("reactivated");
    expect(result.scope_provisioning).toBe("skipped");
    expect(result.reindex_triggered).toBe(false);
  });

  // --- WP-560 Ф3: repository-identity fingerprint ---

  it("refuses (fail-closed) when the repository identity cannot be verified through the App", async () => {
    queryQueue.push([INSTALL_ROW]);
    const { dependencies, fetchMock } = githubIdentity(null, false); // 404 from GET /repos
    const result = await connectSource(ENV, "user-1", "DS-my-strategy", dependencies);
    expect(result.status).toBe("error");
    expect(result.error).toContain("идентичность");
    expect(fetchMock).toHaveBeenCalledWith("https://api.github.com/repos/TserenTserenov/DS-my-strategy", expect.any(Object));
    expect(sqlCalls).toHaveLength(1); // only the installation lookup — nothing written, nothing read
  });

  it("refuses when GITHUB_APP credentials are missing (no token → no identity)", async () => {
    queryQueue.push([INSTALL_ROW]);
    const result = await connectSource(ENV, "user-1", "DS-my-strategy"); // real getInstallationToken → null without App env
    expect(result.status).toBe("error");
    expect(result.error).toContain("идентичность");
  });

  it("rebinds when the stored fingerprint differs: purge + bump + pending job in one transaction", async () => {
    queryQueue.push([INSTALL_ROW]);
    queryQueue.push([{ id: 17, index_generation: 1, active: true, github_repository_id: "111", index_state: "ready" }]); // stored identity ≠ live
    queryQueue.push([{ index_generation: 2 }]); // UPDATE ... RETURNING index_generation
    queryQueue.push([]); // DELETE documents
    queryQueue.push([]); // DELETE file_index_status
    queryQueue.push([], [], []); // search list: bind a legacy name row, upsert 'listed', drop a leftover legacy row
    queryQueue.push([{ id: "job-rebind", generation: "2" }]); // INSERT reindex_jobs ... RETURNING

    const result = await connectSource(ENV, "user-1", "DS-my-strategy", githubIdentity(Number(REPO_ID)).dependencies);

    expect(result.status).toBe("rebound");
    expect(result.rebind_reason).toBe("fingerprint_mismatch");
    expect(result.reindex_job_id).toBe("job-rebind");
    expect(result.index_generation).toBe(2);
    expect(result.reindex_triggered).toBe(false); // index.ts starts the pre-created job
    expect(result.message).toContain("недоступен для чтения");
    expect(sqlTextContaining("DELETE FROM")).toBeDefined();
    const statements = sqlCalls.map(([template]) => (template as TemplateStringsArray).join(" "));
    expect(statements.findIndex(text => text.includes("index_generation = index_generation + 1")))
      .toBeLessThan(statements.findIndex(text => text.includes("DELETE FROM")));
    expect(sqlTextContaining("index_generation = index_generation + 1")).toContain("index_state = 'reindexing'");
    expect(sqlTextContaining("(user_id, source, status, generation)")).toContain("SELECT");
  });

  it("a source the GitHub app created (active, not on the search list) comes back newly_listed, so its index is built", async () => {
    queryQueue.push([INSTALL_ROW]);
    queryQueue.push([{ id: 17, index_generation: 1, active: true, github_repository_id: REPO_ID, index_state: "ready" }]);
    queryQueue.push([{ active: true, searchable: false }]); // searchState: created by the GitHub app, never listed
    queryQueue.push([]); // UPDATE (COALESCE no-op)

    const result = await connectSource(ENV, "user-1", "DS-my-strategy", githubIdentity(Number(REPO_ID)).dependencies);

    expect(result.status).toBe("newly_listed");
    expect(sqlCalls.some(([t]) => (t as TemplateStringsArray).join(" ").includes("AS listing"))).toBe(true);
  });

  it("compares the BIGINT identity as a string — a driver string equals the live numeric id", async () => {
    queryQueue.push([INSTALL_ROW]);
    queryQueue.push([{ id: 17, index_generation: 1, active: true, github_repository_id: REPO_ID, index_state: "ready" }]); // driver returns BIGINT as string
    queryQueue.push([{ active: true, searchable: true }]); // searchState: already on the search list
    queryQueue.push([]); // UPDATE (COALESCE no-op)

    const result = await connectSource(ENV, "user-1", "DS-my-strategy", githubIdentity(Number(REPO_ID)).dependencies);

    expect(result.status).toBe("already_connected");
    expect(sqlTextContaining("DELETE FROM")).toBeUndefined();
  });

  it("legacy row without fingerprint but WITH documents is not trusted: fail-closed rebind", async () => {
    queryQueue.push([INSTALL_ROW]);
    queryQueue.push([{ id: 17, index_generation: 1, active: true, github_repository_id: null, index_state: "ready" }]);
    queryQueue.push([{ cnt: 17 }]); // documents exist under the unverified binding
    queryQueue.push([{ index_generation: 5 }]);
    queryQueue.push([]); // DELETE documents
    queryQueue.push([]); // DELETE file_index_status
    queryQueue.push([], [], []); // search list: bind a legacy name row, upsert 'listed', drop a leftover legacy row
    queryQueue.push([{ id: "job-legacy", generation: 5 }]);

    const result = await connectSource(ENV, "user-1", "DS-my-strategy", githubIdentity(Number(REPO_ID)).dependencies);

    expect(result.status).toBe("rebound");
    expect(result.rebind_reason).toBe("legacy_unverified_with_documents");
    expect(result.reindex_job_id).toBe("job-legacy");
    expect(result.index_generation).toBe(5);
  });

  it("legacy row without fingerprint and without documents just gets bound (no purge)", async () => {
    queryQueue.push([INSTALL_ROW]);
    queryQueue.push([{ id: 17, index_generation: 1, active: false, github_repository_id: null, index_state: "ready" }]);
    queryQueue.push([{ cnt: 0 }]); // no documents
    queryQueue.push([]); // UPDATE ... COALESCE(github_repository_id, ...)

    const result = await connectSource(ENV, "user-1", "DS-my-strategy", githubIdentity(Number(REPO_ID)).dependencies);

    expect(result.status).toBe("reactivated");
    expect(result.rebind_reason).toBeUndefined();
    expect(sqlTextContaining("COALESCE(github_repository_id")).toBeDefined();
    expect(sqlTextContaining("DELETE FROM")).toBeUndefined();
  });
});

describe("connectSource — review fixes (WP-560 Ф3, cold review 02.09)", () => {
  const INSTALL_ROW = { github_username: "TserenTserenov", repos: ["DS-my-strategy"] };
  const REPO_ID = "987654321012";
  function deps(id: number) {
    const fetchMock = vi.fn(async () => responseJson({ id }));
    return { getInstallationToken: vi.fn().mockResolvedValue("ghs_test_token"), fetch: fetchMock as unknown as typeof globalThis.fetch };
  }
  function sqlTexts(): string[] {
    return sqlCalls.map(([t]) => (t as TemplateStringsArray).join(" ")).filter((s) => !isSearchListStatement(s));
  }

  it("same repository but index stuck in 'reindexing' → recovery job with a new generation, no purge", async () => {
    queryQueue.push([INSTALL_ROW]);
    queryQueue.push([{ id: 17, index_generation: 1, active: true, github_repository_id: REPO_ID, index_state: "reindexing" }]);
    queryQueue.push([]); // findLiveReindexJob → nothing alive
    queryQueue.push([{ index_generation: 9 }]); // UPDATE ... RETURNING (no DELETEs before it)
    queryQueue.push([], [], []); // search list: bind a legacy name row, upsert 'listed', drop a leftover legacy row
    queryQueue.push([{ id: "job-recover", generation: 9 }]); // INSERT reindex_jobs

    const result = await connectSource(ENV, "user-1", "DS-my-strategy", deps(Number(REPO_ID)));

    expect(result.status).toBe("rebound");
    expect(result.rebind_reason).toBe("stuck_index_recovery");
    expect(result.reindex_job_id).toBe("job-recover");
    expect(result.index_generation).toBe(9);
    expect(result.message).toContain("повторная переиндексация");
    expect(result.message).not.toContain("был отключён");
    expect(sqlTexts().some((s) => s.includes("DELETE FROM"))).toBe(false);
    expect(sqlTexts().some((s) => s.includes("index_generation = index_generation + 1"))).toBe(true);
  });

  it("legacy row without a binding, disconnected (index 'failed', no documents) → rebuilds instead of a plain reactivation", async () => {
    queryQueue.push([INSTALL_ROW]);
    queryQueue.push([{ id: 17, index_generation: 2, active: false, github_repository_id: null, index_state: "failed" }]);
    queryQueue.push([{ cnt: 0 }]); // no documents
    queryQueue.push([]); // findLiveReindexJob → nothing alive
    queryQueue.push([{ index_generation: 3 }]); // UPDATE ... RETURNING
    queryQueue.push([]); // DELETE documents: a row without a verified binding is cleaned up anyway
    queryQueue.push([]); // DELETE file_index_status
    queryQueue.push([], [], []); // search list: bind a legacy name row, upsert 'listed', drop a leftover legacy row
    queryQueue.push([{ id: "job-legacy-reconnect", generation: 3 }]);
    const result = await connectSource(ENV, "user-1", "DS-my-strategy", deps(Number(REPO_ID)));
    expect(result.status).toBe("rebound");
    expect(result.rebind_reason).toBe("stuck_index_recovery");
    expect(result.reindex_job_id).toBe("job-legacy-reconnect");
    expect(result.message).toContain("был отключён");
    expect(sqlTexts().some((s) => s.includes("COALESCE(github_repository_id"))).toBe(false);
    const lookup = sqlCalls.find(([t]) => (t as TemplateStringsArray).join(" ").includes("kind = 'full'"));
    expect(lookup?.slice(1)).toContain(2); // only a job of the current generation counts as alive
    const bind = sqlCalls.find(([t]) => (t as TemplateStringsArray).join(" ").includes("SET github_repository_id"));
    expect(bind?.slice(1)).toContain(REPO_ID); // the verified repository id is written
    expect(sqlTexts().filter((s) => s.includes("DELETE FROM"))).toHaveLength(2);
  });

  it("reconnect after disconnect (verified binding, inactive, index 'failed') → rebuild without deletes, own message, info log", async () => {
    queryQueue.push([INSTALL_ROW]);
    queryQueue.push([{ id: 17, index_generation: 4, active: false, github_repository_id: REPO_ID, index_state: "failed" }]);
    queryQueue.push([]); // findLiveReindexJob → nothing alive
    queryQueue.push([{ index_generation: 5 }]);
    queryQueue.push([], [], []); // search list: bind a legacy name row, upsert 'listed', drop a leftover legacy row
    queryQueue.push([{ id: "job-reconnect", generation: 5 }]);
    const info = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await connectSource(ENV, "user-1", "DS-my-strategy", deps(Number(REPO_ID)));
      expect(result.status).toBe("rebound");
      expect(result.reindex_job_id).toBe("job-reconnect");
      expect(result.message).toContain("был отключён");
      expect(sqlTexts().some((s) => s.includes("DELETE FROM"))).toBe(false);
      const phases = (spy: typeof info) => spy.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("connect_source_"));
      expect(phases(info).some((line) => line.includes('"phase":"connect_source_reconnected"'))).toBe(true);
      expect(phases(warn)).toEqual([]);
    } finally {
      info.mockRestore();
      warn.mockRestore();
    }
  });

  it("same repository, index 'failed' → same recovery path", async () => {
    queryQueue.push([INSTALL_ROW]);
    queryQueue.push([{ id: 17, index_generation: 1, active: true, github_repository_id: REPO_ID, index_state: "failed" }]);
    queryQueue.push([]); // findLiveReindexJob → nothing alive
    queryQueue.push([{ index_generation: 3 }]);
    queryQueue.push([], [], []); // search list: bind a legacy name row, upsert 'listed', drop a leftover legacy row
    queryQueue.push([{ id: "job-recover-2", generation: 3 }]);
    const result = await connectSource(ENV, "user-1", "DS-my-strategy", deps(Number(REPO_ID)));
    expect(result.status).toBe("rebound");
    expect(result.rebind_reason).toBe("stuck_index_recovery");
  });

  it("reconnect DURING a live reindex does not restart it: no generation bump, points at the running job", async () => {
    queryQueue.push([INSTALL_ROW]);
    queryQueue.push([{ id: 17, index_generation: 1, active: true, github_repository_id: REPO_ID, index_state: "reindexing" }]);
    queryQueue.push([{ id: "job-live" }]); // findLiveReindexJob → running with fresh heartbeat
    queryQueue.push([]); // UPDATE ... COALESCE (plain reconnect)

    const result = await connectSource(ENV, "user-1", "DS-my-strategy", deps(Number(REPO_ID)));

    expect(result.status).toBe("already_connected");
    expect(result.rebind_reason).toBeUndefined();
    expect(result.reindex_job_id).toBe("job-live");
    expect(result.message).toContain("job-live");
    expect(sqlTexts().some((s) => s.includes("index_generation = index_generation + 1"))).toBe(false);
    const live = sqlTexts().find((s) => s.includes("last_heartbeat_at >"));
    expect(live).toContain("status = 'pending'");
    // WP-545 Ф13 cold review: findLiveReindexJob must scope to kind='full' — a running
    // incremental (webhook push) job is not "a rebuild in flight" and must not be mistaken
    // for one by this check (or a dropped filter here would silently pass, since the mocked
    // rows above never carry a `kind` column to begin with).
    expect(live).toContain("kind = 'full'");
  });

  it("losing a first-connect race does not overwrite the winner's identity: re-reads the row and reconciles", async () => {
    queryQueue.push([INSTALL_ROW]);
    queryQueue.push([]); // currentRows — none yet
    queryQueue.push([]); // INSERT ... DO NOTHING RETURNING → conflict, nothing inserted
    queryQueue.push([], [], []); // search list in the same transaction
    queryQueue.push([{ id: 17, index_generation: 1, active: true, github_repository_id: "111", index_state: "ready" }]); // winner bound another repo id
    queryQueue.push([{ index_generation: 2 }]);
    queryQueue.push([]); // DELETE documents
    queryQueue.push([]); // DELETE status
    queryQueue.push([], [], []); // search list: bind a legacy name row, upsert 'listed', drop a leftover legacy row
    queryQueue.push([{ id: "job-race", generation: 2 }]);

    const result = await connectSource(ENV, "user-1", "DS-my-strategy", deps(Number(REPO_ID)));

    expect(result.status).toBe("rebound");
    expect(result.rebind_reason).toBe("fingerprint_mismatch");
    // no silent identity overwrite (the search list upsert, "AS listing", is the person's own list)
    expect(sqlTexts().some((s) => s.includes("DO UPDATE SET") && !s.includes("AS listing"))).toBe(false);
  });
});

describe("resolveUserContext read gate (WP-560 Ф3)", () => {
  it("readers only see active sources whose index is ready", async () => {
    queryQueue.push([]);
    await resolveUserContext(ENV, "user-1");
    const text = (sqlCalls[0][0] as TemplateStringsArray).join(" ");
    // params: [table, userId, searchable predicate, includeReindexing, includeInitialTeamWrite]
    const searchable = sqlCalls[0][3] as string;
    expect(searchable).toContain("user_source.active = true");
    expect(searchable).toContain("knowledge.source_search_list");
    expect(text).toContain("index_state = 'ready'");
    expect(sqlCalls[0][4]).toBe(false);
  });

  it("the indexer opts in to sources that are being rebuilt", async () => {
    queryQueue.push([]);
    await resolveUserContext(ENV, "user-1", { includeReindexing: true });
    expect(sqlCalls[0][4]).toBe(true);
  });

  it("admits a newly bound team source for its first write during indexing", async () => {
    const source = "MimEcoSys/editorial-lpf";
    queryQueue.push(
      [{ source, github_owner: "MimEcoSys", github_repo: "editorial-lpf", source_type: "ds" }],
      [],
      [{ repository_id: 42, installation_id: 7,
        github_owner: "MimEcoSys", github_repo: "editorial-lpf", generation: 1 }],
    );
    const result = await resolveUserContext(
      { ...ENV, GITHUB_TEAM_REPOS_ENABLED: true }, "user-1", { includeInitialTeamWrite: true },
    );

    expect(result.sourceNames).toEqual([source]);
    expect(sqlCalls[0][5]).toBe(true);
    const query = (sqlCalls[0][0] as TemplateStringsArray).join(" ");
    expect(query).toContain("index_state = 'reindexing'");
    expect(query).toContain("index_generation = 1");
    expect(query).toContain("github_user_binding_id = github_repository_id");
  });

  it("does not admit a team source without an active binding", async () => {
    const source = "MimEcoSys/editorial-lpf";
    queryQueue.push(
      [{ source, github_owner: "MimEcoSys", github_repo: "editorial-lpf", source_type: "ds" }],
      [],
      [],
    );
    const result = await resolveUserContext(
      { ...ENV, GITHUB_TEAM_REPOS_ENABLED: true }, "user-1", { includeInitialTeamWrite: true },
    );

    expect(result.sourceNames).toEqual([]);
  });
});

// Деплой-2 группа А (peer-session 2026-07-01-29): faithful port from
// personal-knowledge-mcp/src/index.ts disconnectSource/purgeSource.
describe("disconnectSource", () => {
  // DP.ARCH.015 §3.4 (WP-589 F31): the index of a personal repository goes with the connection.
  function disconnectStatements(): string[] {
    return sqlCalls.map(([template]) => (template as TemplateStringsArray).join(" "));
  }

  it("reports already_disconnected when the source was never connected", async () => {
    queryQueue.push([]); // SELECT ... FOR UPDATE — no row found
    queryQueue.push([]); // UPDATE user_sources
    queryQueue.push([{ cnt: 0 }]); // DELETE documents
    queryQueue.push([{ cnt: 0 }]); // DELETE file_index_status
    queryQueue.push([{ cnt: 0 }]); // cancel jobs
    const result = await disconnectSource(ENV, "user-1", "DS-my-strategy");
    expect(result).toMatchObject({ status: "already_disconnected", documents_kept: 0, documents_deleted: 0 });
    expect(result.error).toContain("не подключён");
  });

  it("answers a successful clean-up, not an error, when no row exists but leftover chunks were deleted", async () => {
    queryQueue.push([]); // SELECT ... FOR UPDATE — no row found
    queryQueue.push([]); // UPDATE user_sources
    queryQueue.push([{ cnt: 3 }]); // DELETE documents — leftovers of a partial purge
    queryQueue.push([{ cnt: 0 }]); // DELETE file_index_status
    queryQueue.push([{ cnt: 0 }]); // cancel jobs
    const result = await disconnectSource(ENV, "user-1", "DS-my-strategy");
    expect(result).toEqual({ source: "DS-my-strategy", status: "already_disconnected", documents_kept: 0, documents_deleted: 3 });
  });

  it("deletes the index of an active source with its statuses and live jobs, fencing it in the same transaction", async () => {
    queryQueue.push([{ active: true }]);
    queryQueue.push([]);
    queryQueue.push([{ cnt: 12 }]);
    queryQueue.push([]);
    queryQueue.push([]);
    const result = await disconnectSource(ENV, "user-1", "DS-my-strategy");
    expect(result).toEqual({ source: "DS-my-strategy", status: "disconnected", documents_kept: 0, documents_deleted: 12 });
    const statements = disconnectStatements();
    expect(statements[0]).toContain("FOR UPDATE");
    expect(statements[1]).toMatch(/active = false, index_state = 'failed',\s+index_generation = index_generation \+ 1/);
    const deletes = sqlCalls.filter(([template]) => (template as TemplateStringsArray).join(" ").includes("DELETE FROM"));
    expect(deletes.map(([, table]) => table)).toEqual(["knowledge.documents", "knowledge.file_index_status"]);
    expect(statements[4]).toContain("SET status = 'cancelled'");
  });

  it("cleans what an earlier soft disconnect left when called again on an inactive source", async () => {
    queryQueue.push([{ active: false }]);
    queryQueue.push([]);
    queryQueue.push([{ cnt: 4 }]);
    queryQueue.push([]);
    queryQueue.push([]);
    const result = await disconnectSource(ENV, "user-1", "DS-my-strategy");
    expect(result).toMatchObject({ status: "already_disconnected", documents_kept: 0, documents_deleted: 4 });
    expect(result.error).toBeUndefined();
  });
});

describe("purgeSource", () => {
  it("reports not_found when the source has no user_sources row", async () => {
    queryQueue.push([]); // sourceRows — no match
    const result = await purgeSource(ENV, "user-1", "DS-my-strategy");
    expect(result.status).toBe("not_found");
    expect(result.documents_deleted).toBe(0);
    expect(result.jobs_deleted).toBe(0);
  });

  it("deletes documents, reindex_jobs, and the user_sources row (irreversible)", async () => {
    queryQueue.push([{ id: 17, source: "DS-my-strategy" }]); // sourceRows — found
    queryQueue.push([{ source: "DS-my-strategy" }]); // lock source until transaction commit
    queryQueue.push([{ cnt: 7 }]); // documents DELETE...RETURNING count
    queryQueue.push([]); // DELETE file_index_status
    queryQueue.push([{ cnt: 2 }]); // reindex_jobs DELETE...RETURNING count
    queryQueue.push([]); // final DELETE user_sources
    queryQueue.push([{ documents: 0, file_index_status: 0, reindex_jobs: 0, user_sources: 0 }]); // re-count after delete
    const result = await purgeSource(ENV, "user-1", "DS-my-strategy");
    expect(result.status).toBe("purged");
    expect(result.documents_deleted).toBe(7);
    expect(result.jobs_deleted).toBe(2);
    expect(result.verified_tables).toEqual(["documents", "file_index_status", "reindex_jobs", "user_sources"]);
    expect(result.remaining).toBeUndefined();
    expect(result.error).toBeUndefined();
    const statements = sqlCalls.map(([template]) => (template as TemplateStringsArray).join(" "));
    expect(statements.findIndex(text => text.includes("FOR UPDATE")))
      .toBeLessThan(statements.findIndex(text => text.includes("DELETE FROM")));
    expect(sqlCalls.some(([template, ...values]) => (template as TemplateStringsArray).join(" ").includes("DELETE FROM")
      && values.some(value => String(value).includes("file_index_status")))).toBe(true);
  });

  it("purges a source that is already inactive: the delete does not depend on the active flag", async () => {
    queryQueue.push([{ id: 21, source: "itikuyig" }]); // sourceRows — row exists, active=false is irrelevant
    queryQueue.push([{ source: "itikuyig" }]);
    queryQueue.push([{ cnt: 361 }]);
    queryQueue.push([]);
    queryQueue.push([{ cnt: 20 }]);
    queryQueue.push([]);
    queryQueue.push([{ documents: 0, file_index_status: 0, reindex_jobs: 0, user_sources: 0 }]);
    const result = await purgeSource(ENV, "user-1", "itikuyig");
    expect(result.status).toBe("purged");
    expect(result.documents_deleted).toBe(361);
    const allSql = sqlCalls.map(([template]) => (template as TemplateStringsArray).join(" ")).join("\n");
    expect(allSql).not.toMatch(/active\s*=\s*true/i);
  });

  it("reports partial, never purged, when the re-count still finds rows", async () => {
    queryQueue.push([{ id: 17, source: "DS-my-strategy" }]);
    queryQueue.push([{ source: "DS-my-strategy" }]);
    queryQueue.push([{ cnt: 7 }]);
    queryQueue.push([]);
    queryQueue.push([{ cnt: 2 }]);
    queryQueue.push([]);
    queryQueue.push([{ documents: 3, file_index_status: 0, reindex_jobs: 1, user_sources: 0 }]);
    const result = await purgeSource(ENV, "user-1", "DS-my-strategy");
    expect(result.status).toBe("partial");
    expect(result.remaining).toEqual({ documents: 3, reindex_jobs: 1 });
    expect(result.error).toContain("Удалено не полностью");
  });

  it("fails closed: an empty re-count result is not reported as purged", async () => {
    queryQueue.push([{ id: 17, source: "DS-my-strategy" }]);
    queryQueue.push([{ source: "DS-my-strategy" }]);
    queryQueue.push([{ cnt: 7 }]);
    queryQueue.push([]);
    queryQueue.push([{ cnt: 2 }]);
    queryQueue.push([]);
    queryQueue.push([]); // the re-count returned no row at all
    const result = await purgeSource(ENV, "user-1", "DS-my-strategy");
    expect(result.status).toBe("partial");
    expect(Object.keys(result.remaining ?? {}).sort()).toEqual(["documents", "file_index_status", "reindex_jobs", "user_sources"]);
  });

  it("a re-count that throws after the commit is partial with unknown counts, not a crash and not purged", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    queryQueue.push([{ id: 17, source: "DS-my-strategy" }]);
    queryQueue.push([{ source: "DS-my-strategy" }]);
    queryQueue.push([{ cnt: 7 }]);
    queryQueue.push([]);
    queryQueue.push([{ cnt: 2 }]);
    queryQueue.push([]);
    queryQueue.push(new Error("connection reset")); // the re-count itself fails
    const result = await purgeSource(ENV, "user-1", "DS-my-strategy");
    logged.mockRestore();
    expect(result.status).toBe("partial");
    expect(result.documents_deleted).toBe(7);
    expect(Object.values(result.remaining ?? {})).toEqual([-1, -1, -1, -1]);
    expect(result.error).toContain("проверить результат не удалось");
  });

  it("deletes leftover index rows even when the source row is already gone (retry after a partial purge)", async () => {
    queryQueue.push([]); // no user_sources row
    queryQueue.push([{ n: 3 }]); // but 3 index rows still carry this source name
    queryQueue.push([{ cnt: 3 }]); // documents DELETE...RETURNING count (no fence statement this time)
    queryQueue.push([]); // file_index_status
    queryQueue.push([{ cnt: 0 }]); // reindex_jobs
    queryQueue.push([]); // user_sources DELETE (nothing to delete)
    queryQueue.push([{ documents: 0, file_index_status: 0, reindex_jobs: 0, user_sources: 0 }]);
    const result = await purgeSource(ENV, "user-1", "DS-my-strategy");
    expect(result.status).toBe("purged");
    expect(result.documents_deleted).toBe(3);
    const statements = sqlCalls.map(([template]) => (template as TemplateStringsArray).join(" "));
    expect(statements.some(text => text.includes("FOR UPDATE"))).toBe(false);
    expect(statements.some(text => text.includes("DELETE FROM"))).toBe(true);
  });

  it("counts the team subscription row too for a team source", async () => {
    queryQueue.push([{ id: 5, source: "org/repo" }]);
    queryQueue.push([{ source: "org/repo" }]);
    queryQueue.push([{ cnt: 1 }]);
    queryQueue.push([]);
    queryQueue.push([{ cnt: 0 }]);
    queryQueue.push([], []); // set_config and the search list row left behind
    queryQueue.push([]);
    queryQueue.push([]); // team subscription DELETE
    queryQueue.push([{ documents: 0, file_index_status: 0, reindex_jobs: 0, user_sources: 0 }]);
    queryQueue.push([{ n: 1 }]); // a subscription row is still there
    const result = await purgeSource({ ...ENV, GITHUB_TEAM_REPOS_ENABLED: true }, "user-1", "org/repo");
    expect(result.status).toBe("partial");
    expect(result.remaining).toEqual({ github_team_reindex_subscriptions: 1 });
    expect(result.verified_tables).toContain("github_team_reindex_subscriptions");
  });
});

describe("listOwnedSourceNames", () => {
  it("returns every source name the user owns or still has index rows under, always bound to the user", async () => {
    queryQueue.push([{ source: "DS-strategy" }, { source: "MIM" }, { source: "itikuyig" }]);
    const names = await listOwnedSourceNames(ENV, "user-1");
    expect(names).toEqual(["DS-strategy", "MIM", "itikuyig"]);
    const [template, ...values] = sqlCalls[0];
    const text = (template as TemplateStringsArray).join(" ");
    expect(text).not.toMatch(/active/i);
    expect(text.match(/WHERE user_id = /g)).toHaveLength(4); // user_sources + documents + status + jobs
    expect(values.filter(value => value === "user-1")).toHaveLength(4);
  });
});

describe("canonicalContentsPath (WP-7 Ф96 rework — safe live-read path)", () => {
  it("encodes each segment and joins with the prefix", () => {
    expect(canonicalContentsPath("archive", "docs/мой файл#1.md")).toBe("archive/docs/%D0%BC%D0%BE%D0%B9%20%D1%84%D0%B0%D0%B9%D0%BB%231.md");
    expect(canonicalContentsPath("", "docs/plain.md")).toBe("docs/plain.md");
  });

  it("collapses dot segments and duplicate separators", () => {
    expect(canonicalContentsPath("", "docs//./sub/../plain.md")).toBe("docs/plain.md");
  });

  it("rejects escape attempts, absolute paths, backslashes and NUL", () => {
    for (const bad of ["../up.md", "a/../../up.md", "/abs.md", "a\\b.md", "a\0b.md", ""]) {
      expect(() => canonicalContentsPath("archive", bad), bad).toThrow();
    }
  });
});

describe("personalGetDocumentWithSha (WP-7 Ф96 rework — live-first)", () => {
  const LIVE_SHA = "f".repeat(40);
  function liveBody() {
    return responseJson({ sha: LIVE_SHA, content: btoa(unescape(encodeURIComponent("live body"))), encoding: "base64" });
  }

  it("reads GitHub directly when source is given, without querying the index", async () => {
    const calls = queuedFetch([...installationTokenResponses(), liveBody()]);
    const result = await personalGetDocumentWithSha(ENV_WITH_APP, ctx(), "notes/idea.md", "DS-my-strategy");
    expect(result?.kind).toBe("document");
    if (result?.kind !== "document") throw new Error("unreachable");
    expect(result.sha).toBe(LIVE_SHA);
    expect(result.content).toBe("live body");
    expect(queryQueue.length).toBe(0); // nothing pre-queued, nothing consumed — index untouched
    expect(calls.filter(c => c.url.includes("/contents/")).length).toBe(1);
  });

  it("survives an index miss when the user has exactly one source (the stale-index scenario)", async () => {
    // A single connected source resolves before the index is ever consulted
    // (personalGetDocumentWithSha's early-return branch) — no index queries
    // happen in this scenario, only the installation-token lookup below.
    queuedFetch([...installationTokenResponses(), liveBody()]);
    const result = await personalGetDocumentWithSha(ENV_WITH_APP, ctx(), "notes/brand-new.md");
    expect(result?.kind).toBe("document");
  });

  it("returns source_required on an index miss with several sources", async () => {
    queryQueue.push([]); // v2 query
    queuedFetch([]);
    const twoSources = ctx({ sourceNames: ["DS-my-strategy", "DS-other"] });
    const result = await personalGetDocumentWithSha(ENV_WITH_APP, twoSources, "notes/unknown.md");
    expect(result?.kind).toBe("source_required");
    if (result?.kind !== "source_required") throw new Error("unreachable");
    expect(result.sources).toEqual(["DS-my-strategy", "DS-other"]);
  });

  it("strips a legacy ::chunk suffix before the live read", async () => {
    const calls = queuedFetch([...installationTokenResponses(), liveBody()]);
    const result = await personalGetDocumentWithSha(ENV_WITH_APP, ctx(), "notes/idea.md::000001::intro", "DS-my-strategy");
    expect(result?.kind).toBe("document");
    const contentsCall = calls.find(c => c.url.includes("/contents/"));
    expect(contentsCall?.url.endsWith("/contents/notes/idea.md")).toBe(true);
  });
});

describe("writeToGitHub — expected_sha validation and 422 mapping (WP-7 Ф96 rework)", () => {
  const CUR_SHA = "a".repeat(40);

  it("refuses a malformed expected_sha as invalid_expected_sha before any PUT", async () => {
    for (const bad of ["", "abc", "z".repeat(40)]) {
      const calls = queuedFetch([...installationTokenResponses(), responseJson({ sha: CUR_SHA, content: "", encoding: "base64" })]);
      const result = await writeToGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", "content", "update", {}, bad);
      expect(result.success).toBe(false);
      expect(result.reason, JSON.stringify(bad)).toBe("invalid_expected_sha");
      expect(calls.some(c => c.method === "PUT")).toBe(false);
    }
  });

  it("maps a 422 without sha in the message to github_validation_error, not version_mismatch", async () => {
    queuedFetch([
      ...installationTokenResponses(),
      responseJson({ sha: CUR_SHA, content: "", encoding: "base64" }),
      responseJson({ message: "path contains a malformed segment" }, 422),
    ]);
    const result = await writeToGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", "content", "update", {}, CUR_SHA);
    expect(result.success).toBe(false);
    expect(result.reason).toBe("github_validation_error");
  });

  it("still maps a 422 that names the sha to version_mismatch", async () => {
    queuedFetch([
      ...installationTokenResponses(),
      responseJson({ sha: CUR_SHA, content: "", encoding: "base64" }),
      responseJson({ message: '"sha" wasn\'t supplied' }, 422),
    ]);
    const result = await writeToGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", "content", "update", {}, CUR_SHA);
    expect(result.success).toBe(false);
    expect(result.reason).toBe("version_mismatch");
  });
});

describe("canonicalContentsPath — malicious pathPrefix (WP-7 Ф96 round-2)", () => {
  it("rejects a prefix that escapes or carries forbidden characters", () => {
    for (const badPrefix of ["../private", "a/../../private", "a\\b", "a\0b"]) {
      expect(() => canonicalContentsPath(badPrefix, "docs/ok.md"), badPrefix).toThrow();
    }
  });

  it("still accepts a benign prefix with redundant separators", () => {
    expect(canonicalContentsPath("archive//sub/", "doc.md")).toBe("archive/sub/doc.md");
  });
});

describe("writeToGitHub — sha case and length edge cases (WP-7 Ф96 round-2)", () => {
  const CUR_SHA = "a".repeat(40);

  it("accepts an uppercase expected_sha for a lowercase GitHub sha — same version, not a conflict", async () => {
    const calls = queuedFetch([
      ...installationTokenResponses(),
      responseJson({ sha: CUR_SHA, content: "", encoding: "base64" }),
      responseJson({ content: { sha: "b".repeat(40), html_url: "https://github.com/x" } }),
    ]);
    const result = await writeToGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", "content", "update", {}, CUR_SHA.toUpperCase());
    expect(result.success).toBe(true);
    expect(calls.filter(c => c.method === "PUT")).toHaveLength(1);
  });

  it("rejects sha lengths 41 and 63 as invalid_expected_sha", async () => {
    for (const bad of ["a".repeat(41), "a".repeat(63)]) {
      queuedFetch([...installationTokenResponses(), responseJson({ sha: CUR_SHA, content: "", encoding: "base64" })]);
      const result = await writeToGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", "content", "update", {}, bad);
      expect(result.reason, String(bad.length)).toBe("invalid_expected_sha");
      vi.unstubAllGlobals();
    }
  });
});

describe("personalGetDocumentLive — sha shape validation (WP-7 Ф96 round-2)", () => {
  it("reports a malformed GitHub sha without treating it as a missing file", async () => {
    queuedFetch([
      ...installationTokenResponses(),
      responseJson({ sha: "not-a-real-sha", content: btoa("x"), encoding: "base64" }),
    ]);
    await expect(personalGetDocumentLive(ENV_WITH_APP, ctx(), "notes/idea.md", "DS-my-strategy"))
      .rejects.toMatchObject({ code: "dependency_invalid_response", stage: "github_content" });
  });
});

describe("personalGetDocumentWithSha — single source bypasses the index entirely (WP-7 Ф96 round-2)", () => {
  it("performs the live read with zero index queries for a single-source user", async () => {
    const LIVE_SHA = "e".repeat(40);
    queuedFetch([
      ...installationTokenResponses(),
      responseJson({ sha: LIVE_SHA, content: btoa(unescape(encodeURIComponent("body"))), encoding: "base64" }),
    ]);
    // No queryQueue entries prepared: any index query would consume from an
    // empty queue and (worse) prove the index is still on the critical path.
    const result = await personalGetDocumentWithSha(ENV_WITH_APP, ctx(), "notes/brand-new.md");
    expect(result?.kind).toBe("document");
    expect(queryQueue.length).toBe(0);
  });
});

describe("writeToGitHub — enforced expected_sha on an existing path (WP-7 Ф99, closed 26.09)", () => {
  const CUR = "a".repeat(40);

  it("rejects overwrite of an existing file with sha_required before any PUT", async () => {
    const calls = queuedFetch([
      ...installationTokenResponses(),
      responseJson({ sha: CUR, content: "", encoding: "base64" }),
    ]);
    const result = await writeToGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", "update", "update");
    expect(result.success).toBe(false);
    expect(result.reason).toBe("sha_required");
    expect(result.current_sha).toBe(CUR);
    expect(calls.some(c => c.method === "PUT")).toBe(false);
  });

  it("creating a new file needs no expected_sha and succeeds", async () => {
    queuedFetch([
      ...installationTokenResponses(),
      { ok: false, status: 404 } as Response,
      responseJson({ content: { sha: "b".repeat(40), html_url: "https://github.test/x" } }),
    ]);
    const result = await writeToGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/new.md", "body", "create");
    expect(result.success).toBe(true);
    expect(result.reason).toBeUndefined();
  });

  it("update with a matching expected_sha succeeds", async () => {
    queuedFetch([
      ...installationTokenResponses(),
      responseJson({ sha: CUR, content: "", encoding: "base64" }),
      responseJson({ content: { sha: "b".repeat(40), html_url: "https://github.test/x" } }),
    ]);
    const result = await writeToGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", "update", "update", {}, CUR);
    expect(result.success).toBe(true);
    expect(result.reason).toBeUndefined();
  });
});


describe("read failures remain distinguishable from missing documents", () => {
  it("does not turn a source-context database failure into no connected sources", async () => {
    queryQueue.push(new Error("synthetic database connection refused"));
    await expect(resolveUserContext(ENV, "test-user")).rejects.toMatchObject({
      code: "source_context_unavailable", stage: "context",
    });
    expect(sqlCalls).toHaveLength(1);
  });

  it.each([
    ["document", () => personalGetDocument(ENV, ctx(), "note.md", "DS-my-strategy")],
    ["sources", () => personalListSources(ENV, ctx())],
    ["documents", () => personalListDocuments(ENV, ctx())],
    ["paths", () => personalListPath(ENV, ctx())],
  ] as const)("bounds a stalled %s query without declaring absence", async (_name, read) => {
    vi.useFakeTimers();
    queryQueue.push(new Promise(() => {}));
    const assertion = expect(read()).rejects.toMatchObject({ code: "dependency_timeout", stage: "database" });
    await vi.advanceTimersByTimeAsync(5_001);
    await assertion;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps a keyword fallback database failure distinct from an empty search", async () => {
    queuedFetch([responseJson({}, 403)]);
    queryQueue.push(new Error("PRIVATE-DATABASE-DETAIL"));
    await expect(personalSearchDocuments(ENV, ctx(), "finding my notes", undefined, 5))
      .rejects.toMatchObject({ code: "dependency_unavailable", stage: "database" });
  });

  it.each([null, {}, { token: "" }])("identifies malformed installation-token responses at their own stage: %j", async body => {
    queryQueue.push([{ installation_id: 42, github_username: "TserenTserenov" }]);
    queuedFetch([responseJson(body)]);
    await expect(personalGetDocumentLive(ENV_WITH_APP, ctx(), "note.md", "DS-my-strategy"))
      .rejects.toMatchObject({ code: "dependency_invalid_response", stage: "github_token" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("does not retry embeddings before a long Retry-After", async () => {
    queuedFetch([new Response("", { status: 429, headers: { "retry-after": "90" } })]);
    await expect(personalGetEmbedding("synthetic", "query"))
      .rejects.toMatchObject({ code: "dependency_rate_limited", retryAfterSeconds: 90 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("rejects a malformed embedding before sending it to the vector database", async () => {
    queuedFetch([responseJson({ data: [{ embedding: [1, 2] }] })]);
    await expect(personalGetEmbedding("synthetic", "query"))
      .rejects.toMatchObject({ code: "dependency_invalid_response", stage: "embeddings" });
    expect(sqlCalls).toHaveLength(0);
  });

  it.each([403, 429, 503])("preserves GitHub Contents HTTP %i as an actionable failure", async status => {
    queuedFetch([...installationTokenResponses(), responseJson({ message: "private upstream body" }, status)]);
    await expect(personalGetDocumentLive(ENV_WITH_APP, ctx(), "notes/idea.md", "DS-my-strategy"))
      .rejects.toMatchObject({ stage: "github_content", status });
  });

  it("preserves a GitHub installation-token refusal rather than claiming the file is absent", async () => {
    queryQueue.push([{ installation_id: 42, github_username: "TserenTserenov" }]);
    queuedFetch([responseJson({ message: "private upstream body" }, 403)]);
    await expect(personalGetDocumentLive(ENV_WITH_APP, ctx(), "notes/idea.md", "DS-my-strategy"))
      .rejects.toMatchObject({ stage: "github_token", status: 403 });
  });

  // The shared ivfflat index loses most of a large account's rows; "+ 0" keeps the planner off it.
  it.each([
    ["personal_search", () => personalSearchDocuments(ENV, ctx(), "finding my notes", undefined, 5)],
    ["memory_search", () => personalMemorySearch(ENV, ctx(), "finding my notes", undefined, 5)],
  ] as const)("%s orders by the exact distance, not by the shared vector index", async (_name, search) => {
    queuedFetch([responseJson({ data: [{ embedding: Array(1024).fill(0.1) }] })]);
    queryQueue.push([]);
    await search();
    const [template] = sqlCalls[0] as [TemplateStringsArray];
    expect(template.join("?")).toContain("ORDER BY (embedding <=> ?::vector) + 0");
  });

  it("falls back to scoped keyword search when embeddings refuse access, and marks degradation", async () => {
    queuedFetch([responseJson({ error: "private upstream body" }, 403)]);
    queryQueue.push([{ filename: "notes/idea.md", content: "keyword result", source: "DS-my-strategy", source_type: "ds", score: 0.8 }]);
    const result = await personalSearchDocuments(ENV, ctx(), "finding my notes", "DS-my-strategy", 5);
    expect(result).toHaveLength(1);
    expect(result[0].content).toBe("keyword result");
    expect(result).toHaveProperty("degradation.status", 403);
    const [template, ...values] = sqlCalls[0] as [TemplateStringsArray, ...unknown[]];
    expect(template.join(" ")).toContain("user_id =");
    expect(values).toContain(ctx().userId);
    expect(values).toContainEqual(ctx().sourceNames);
    expect(values).toContain("DS-my-strategy");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("ties the refusal record, the keyword fallback record and the read stages to one trace id (WP-560 Ф23)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    queuedFetch([responseJson({ error: "private upstream body" }, 403)]);
    queryQueue.push([]);
    await personalSearchDocuments(ENV, ctx(), "finding my notes", "DS-my-strategy", 5);
    const records = [...warn.mock.calls, ...info.mock.calls].map(([line]) => JSON.parse(String(line)));
    warn.mockRestore();
    info.mockRestore();
    const refused = records.find(r => r.event === "embeddings_refused");
    const fallback = records.find(r => r.event === "personal_search_keyword_fallback");
    const stage = records.find(r => r.event === "read_stage" && r.stage === "embedding");
    expect(refused?.trace_id).toEqual(expect.any(String));
    expect(fallback?.trace_id).toBe(refused?.trace_id);
    expect(stage?.trace_id).toBe(refused?.trace_id);
    expect(JSON.stringify(records)).not.toContain("private upstream body");
  });

  it("sends the trace id to the provider and keeps a reflected query word out of the refusal record (WP-560 Ф23)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const calls = queuedFetch([new Response(JSON.stringify({ error: { code: "notes" } }), { status: 403, headers: { "x-request-id": "notes", "cf-ray": "8a1b2c3d4e5f-FRA" } })]);
    queryQueue.push([]);
    await personalSearchDocuments(ENV, ctx(), "finding my notes", "DS-my-strategy", 5);
    const refused = warn.mock.calls.map(([line]) => JSON.parse(String(line))).find(r => r.event === "embeddings_refused");
    expect(refused?.trace_id).toEqual(expect.stringMatching(/\S/));
    expect(calls[0].headers.get("X-Request-ID")).toBe(refused?.trace_id);
    expect(refused).toMatchObject({ trace_id_sent: true, cf_ray: "8a1b2c3d4e5f-FRA", request_id: null, has_request_id: true, provider_code: null });
  });

  it("keeps a provider code that reflects the API key out of the refusal record (WP-560 Ф23)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    queuedFetch([new Response(JSON.stringify({ error: { code: "keyecho_region" } }), { status: 403 })]);
    queryQueue.push([]);
    await personalSearchDocuments({ ...ENV, OPENROUTER_API_KEY: "sk-or-v1-keyecho_region-000" }, ctx(), "finding my notes", "DS-my-strategy", 5);
    const refused = warn.mock.calls.map(([line]) => JSON.parse(String(line))).find(r => r.event === "embeddings_refused");
    expect(refused).toMatchObject({ body_shape: "json_error", provider_code: null });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("keyecho_region");
  });

  it("marks a provider-refused query text as rejected input, not lost access (WP-560 Ф23)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    queuedFetch([responseJson({ error: { code: 403, message: "input was flagged", metadata: { reasons: ["x"] } } }, 403)]);
    queryQueue.push([]);
    const result = await personalSearchDocuments(ENV, ctx(), "finding my notes", "DS-my-strategy", 5);
    expect(result).toHaveLength(0);
    expect(result).toHaveProperty("degradation.error", "dependency_input_rejected");
    expect(result).toHaveProperty("degradation.error_code", "validation");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("does not expose provider response text in an embeddings failure", async () => {
    queuedFetch([responseJson({ error: "PRIVATE-SENTINEL" }, 403)]);
    let failure: unknown;
    try { await personalGetEmbedding("synthetic-key", "synthetic query"); } catch (error) { failure = error; }
    expect(failure).toMatchObject({ stage: "embeddings", status: 403 });
    expect(String(failure)).not.toContain("PRIVATE-SENTINEL");
  });
});

describe("private search normalizes SQL limits across every route", () => {
  const hit = { filename: "notes/found.md", content: "found", source: "DS-my-strategy", source_type: "ds", score: 0.9 };
  const cases: [unknown, number][] = [
    [undefined, 5], [null, 5], ["20", 5], [NaN, 5], [Infinity, 5],
    [-3, 1], [0, 1], [2.9, 2], [20, 20], [100_000, 20],
  ];

  for (const route of ["keyword", "vector", "embedding fallback", "low-confidence fallback", "empty keyword fallback"]) {
    it.each(cases)(route + " sends a bounded SQL limit for %j", async (input, expected) => {
      const isKeyword = route === "keyword" || route === "empty keyword fallback";
      if (route !== "keyword") queuedFetch([route === "embedding fallback"
        ? responseJson({}, 403)
        : responseJson({ data: [{ embedding: Array(1024).fill(0.1) }] })]);
      if (route === "empty keyword fallback") queryQueue.push([]);
      if (route === "low-confidence fallback") queryQueue.push([{ ...hit, score: 0.1 }]);
      queryQueue.push([hit]);

      const result = await personalSearchDocuments(ENV, ctx(), isKeyword ? "DP.ROLE.039" : "finding my notes",
        "DS-my-strategy", input as number);
      expect(result[0]).toMatchObject({ filename: hit.filename, content: hit.content, score: hit.score });
      expect(sqlCalls).toHaveLength(route === "low-confidence fallback" || route === "empty keyword fallback" ? 2 : 1);
      for (const [template, ...values] of sqlCalls as [TemplateStringsArray, ...unknown[]][]) {
        expect(template.join(" ")).toContain("LIMIT ");
        expect(values.at(-1)).toBe(expected);
        expect(values).toContain(ctx().userId);
        expect(values).toContainEqual(ctx().sourceNames);
        expect(values).toContain("DS-my-strategy");
      }
    });
  }
});

describe("private search shares one overall deadline", () => {
  const hit = { filename: "notes/found.md", content: "found", source: "DS-my-strategy", source_type: "ds", score: 0.9 };
  const embeddingResponse = () => responseJson({ data: [{ embedding: Array(1024).fill(0.1) }] });
  const capture = <T>(pending: Promise<T>) => pending.then(value => ({ value, error: undefined }), error => ({ value: undefined, error }));

  it("allows a healthy nine-second unscoped keyword query", async () => {
    vi.useFakeTimers();
    queryQueue.push(new Promise(resolve => setTimeout(() => resolve([hit]), 9_000)));
    const outcome = capture(personalSearchDocuments(ENV, ctx(), "DP.ROLE.039", undefined));
    await vi.advanceTimersByTimeAsync(9_001);
    expect(await outcome).toMatchObject({ value: [expect.objectContaining({ filename: hit.filename })], error: undefined });
    expect(sqlCalls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives a low-confidence keyword fallback only the remainder after embedding and vector search", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(() => new Promise(resolve => setTimeout(() => resolve(embeddingResponse()), 7_000))));
    let finishVector!: (rows: unknown[]) => void;
    queryQueue.push(new Promise(resolve => { finishVector = resolve; }), new Promise(() => {}));
    const outcome = capture(personalSearchDocuments(ENV, ctx(), "finding my notes", undefined));
    await vi.advanceTimersByTimeAsync(15_000);
    finishVector([{ ...hit, score: 0.1 }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(sqlCalls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(5_001);
    expect(await outcome).toMatchObject({ error: { code: "dependency_timeout", stage: "database" } });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("answers by keywords when the vector query outlives its twelve seconds, and marks degradation", async () => {
    vi.useFakeTimers();
    queuedFetch([embeddingResponse()]);
    queryQueue.push(new Promise(() => {}), [hit]);
    const outcome = capture(personalSearchDocuments(ENV, ctx(), "finding my notes", undefined));
    await vi.advanceTimersByTimeAsync(11_999);
    expect(sqlCalls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    const { value } = await outcome;
    expect(value?.map(result => result.filename)).toEqual([hit.filename]);
    expect(value).toHaveProperty("degradation.error", "dependency_timeout");
    expect(value).toHaveProperty("degradation.stage", "database");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reports a failed vector query instead of hiding it behind the keyword search", async () => {
    queuedFetch([embeddingResponse()]);
    queryQueue.push(new Error("synthetic database failure"), [hit]);
    const outcome = await capture(personalSearchDocuments(ENV, ctx(), "finding my notes", undefined));
    expect(outcome).toMatchObject({ error: { code: "dependency_unavailable", stage: "database" } });
    expect(sqlCalls).toHaveLength(1);
  });

  it("bounds a stalled embedding plus stalled keyword database by twenty seconds total", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    queryQueue.push(new Promise(() => {}));
    let settled = false;
    const outcome = capture(personalSearchDocuments(ENV, ctx(), "finding my notes", undefined)).then(result => { settled = true; return result; });
    await vi.advanceTimersByTimeAsync(8_000);
    expect(sqlCalls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(11_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toMatchObject({ error: { code: "dependency_timeout", stage: "database" } });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sqlCalls).toHaveLength(1); // the fallback started at 8s; no new read starts at 20s
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not retry a rate-limited embedding when Retry-After exceeds the remaining budget", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(() => new Promise(resolve => setTimeout(() => resolve(
      new Response("", { status: 429, headers: { "Retry-After": "3" } }),
    ), 1_000))));
    const outcome = capture(personalGetEmbedding("synthetic-key", "finding my notes", Date.now() + 3_000));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await outcome).toMatchObject({ error: { code: "dependency_rate_limited", stage: "embeddings", retryAfterSeconds: 3 } });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sqlCalls).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("caps embeddings by the remaining three seconds after a slow empty keyword search", async () => {
    vi.useFakeTimers();
    queryQueue.push(new Promise(resolve => setTimeout(() => resolve([]), 17_000)));
    const embedding = vi.fn((_url: unknown, _init?: RequestInit) => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", embedding);
    const outcome = capture(personalSearchDocuments(ENV, ctx(), "DP.ROLE.039", undefined));
    await vi.advanceTimersByTimeAsync(17_000);
    expect(embedding).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await outcome).toMatchObject({ error: { code: "dependency_timeout" } });
    expect(embedding.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(sqlCalls).toHaveLength(1); // expired budget must not start another SQL query
  });

  it("starts no next dependency when the initial keyword read exhausts the whole budget", async () => {
    vi.useFakeTimers();
    queryQueue.push(new Promise(resolve => setTimeout(() => resolve([]), 20_000)));
    const embedding = vi.fn();
    vi.stubGlobal("fetch", embedding);
    const outcome = capture(personalSearchDocuments(ENV, ctx(), "DP.ROLE.039", undefined));
    await vi.advanceTimersByTimeAsync(20_001);
    expect(await outcome).toMatchObject({ error: { code: "dependency_timeout" } });
    expect(sqlCalls).toHaveLength(1);
    expect(embedding).not.toHaveBeenCalled();
  });

  it.each(["success", "timeout"])("applies the same shared budget to memory search (%s)", async (mode) => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(() => new Promise(resolve => setTimeout(() => resolve(embeddingResponse()), 7_000))));
    let finishQuery!: (rows: unknown[]) => void;
    queryQueue.push(new Promise(resolve => { finishQuery = resolve; }));
    const outcome = capture(personalMemorySearch(ENV, ctx(), "finding my notes", undefined));
    await vi.advanceTimersByTimeAsync(16_000); // embedding 7s, database 9s
    if (mode === "success") {
      finishQuery([{ ...hit, base_score: 0.9, updated_at: new Date().toISOString() }]);
      expect(await outcome).toMatchObject({ value: [expect.objectContaining({ filename: hit.filename })], error: undefined });
    } else {
      await vi.advanceTimersByTimeAsync(4_001);
      expect(await outcome).toMatchObject({ error: { code: "dependency_timeout", stage: "database" } });
    }
    expect(sqlCalls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});


it("reads all v2 chunks and legacy fallback in one document snapshot", async () => {
  queryQueue.push([
    { filename: "note.md", content: "one ", source: "DS-my-strategy", source_type: "ds", protocol_version: 2, chunk_ordinal: 1 },
    { filename: "note.md", content: "two", source: "DS-my-strategy", source_type: "ds", protocol_version: 2, chunk_ordinal: 2 },
    { filename: "note.md::old", content: "stale fragment", source: "DS-my-strategy", source_type: "ds", protocol_version: 1, chunk_ordinal: null },
  ]);
  const doc = await personalGetDocument(ENV, ctx(), "note.md", "DS-my-strategy");
  expect(doc?.content).toBe("one two");
  expect(sqlCalls).toHaveLength(1);
  const statement = (sqlCalls[0][0] as TemplateStringsArray).join(" ");
  expect(statement).toContain("PARTITION BY source");
  expect(statement).toContain("OR representation_rank = 1");
});

describe("private search stage diagnostics", () => {
  it("marks a stalled keyword read and returns a typed timeout without logging private inputs", async () => {
    vi.useFakeTimers();
    const logs = vi.spyOn(console, "info").mockImplementation(() => {});
    queryQueue.push(new Promise(() => {}));
    const pending = personalSearchDocuments(ENV, ctx(), "DP.ROLE.039 PRIVATE-QUERY", undefined);
    const assertion = expect(pending).rejects.toMatchObject({ code: "dependency_timeout", stage: "database" });
    expect(logs.mock.calls.map(([line]) => JSON.parse(line).stage)).toEqual(["search", "keyword"]);
    await vi.advanceTimersByTimeAsync(20_000);
    await assertion;
    const events = logs.mock.calls.map(([line]) => JSON.parse(line));
    expect(events.filter(row => row.phase === "end").map(row => [row.stage, row.outcome])).toEqual([["keyword", "error"], ["search", "error"]]);
    expect(new Set(events.map(row => row.trace_id)).size).toBe(1);
    expect(JSON.stringify(events)).not.toContain("PRIVATE-QUERY");
    expect(JSON.stringify(events)).not.toContain(ctx().userId);
    expect(sqlCalls).toHaveLength(1);
    logs.mockRestore();
  });
});

// DP.ARCH.015 §3.4, answer to WP-589 И-44 point 4: a file closed to the platform is not given out on
// a direct read either. The flag is read from the version fetched; the error is not "not found".
describe("closed file is not given out on a direct read (WP-589 F31 slice 2, part 1)", () => {
  const SHA = "c".repeat(40);
  const encode = (text: string) => btoa(unescape(encodeURIComponent(text)));
  const CLOSED = "---\ntitle: Личное\nplatform: closed\n---\nСекретный текст\n";

  it("refuses the live read of a closed file with a closed-to-platform error, not null", async () => {
    queuedFetch([...installationTokenResponses(), responseJson({ sha: SHA, content: encode(CLOSED), encoding: "base64" })]);
    await expect(personalGetDocumentLive(ENV_WITH_APP, ctx(), "notes/private.md", "DS-my-strategy"))
      .rejects.toBeInstanceOf(ClosedToPlatformError);
  });

  it("refuses a prior version (ref) whose header carries the flag", async () => {
    queuedFetch([...installationTokenResponses(), responseJson({ sha: SHA, content: encode(CLOSED), encoding: "base64" })]);
    await expect(personalGetDocumentLive(ENV_WITH_APP, ctx(), "notes/private.md", "DS-my-strategy", "f".repeat(40)))
      .rejects.toMatchObject({ code: "closed_to_platform", path: "notes/private.md" });
  });

  it("still gives out a file that only mentions the flag in its body", async () => {
    const open = "# Заметка\n\nplatform: closed — так закрывают файл.\n";
    queuedFetch([...installationTokenResponses(), responseJson({ sha: SHA, content: encode(open), encoding: "base64" })]);
    const doc = await personalGetDocumentLive(ENV_WITH_APP, ctx(), "notes/howto.md", "DS-my-strategy");
    expect(doc?.content).toBe(open);
  });

  it("refuses a closed file still found in the index before the next reindex", async () => {
    queryQueue.push([{ filename: "notes/private.md", content: CLOSED, source: "DS-my-strategy", source_type: "ds", protocol_version: 2, chunk_ordinal: 1 }]);
    await expect(personalGetDocument(ENV, ctx(), "notes/private.md", "DS-my-strategy")).rejects.toBeInstanceOf(ClosedToPlatformError);
  });

  it("does not edit a closed file: str_replace stops after the read, nothing is written", async () => {
    const calls = queuedFetch([...installationTokenResponses(), responseJson({ sha: SHA, content: encode(CLOSED), encoding: "base64" })]);
    await expect(strReplaceInGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/private.md", "Секретный", "Открытый", "edit", SHA))
      .rejects.toBeInstanceOf(ClosedToPlatformError);
    expect(calls.some(call => call.url.includes("/contents/notes/private.md"))).toBe(true); // it did read
    expect(calls.some(call => call.method === "PUT")).toBe(false);
  });
});

// WP-589 F31 slice 2, part 1a: a file closed to the platform is not changed or deleted either. The
// read refuses since #170; this closes a blind replace with a sha taken from elsewhere (sha_required
// used to return it) and deletion.
describe("closed file is not changed or deleted (WP-589 F31 slice 2, part 1a)", () => {
  const SHA = "c".repeat(40);
  const encode = (text: string) => btoa(unescape(encodeURIComponent(text)));
  const CLOSED = "---\nplatform: closed\n---\nСекретный текст\n";
  const closedFile = () => responseJson({ sha: SHA, content: encode(CLOSED), encoding: "base64" });

  it("refuses a replace over a closed file with the right sha, before any PUT", async () => {
    const calls = queuedFetch([...installationTokenResponses(), closedFile()]);
    const result = await writeToGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/private.md", "перезапись", "update", {}, SHA);
    expect(result).toMatchObject({ success: false, reason: "closed_to_platform" });
    expect(calls.some(call => call.method === "PUT")).toBe(false);
  });

  it("does not hand out the current sha of a closed file when no sha is given", async () => {
    queuedFetch([...installationTokenResponses(), closedFile()]);
    const result = await writeToGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/private.md", "перезапись", "update");
    expect(result).toMatchObject({ success: false, reason: "closed_to_platform" });
    expect(result.current_sha).toBeUndefined();
  });

  it("recognises a closed file over 1 MB through the blob of the same sha", async () => {
    const calls = queuedFetch([
      ...installationTokenResponses(),
      responseJson({ sha: SHA, content: "", encoding: "none" }),
      responseJson({ sha: SHA, content: encode(CLOSED), encoding: "base64" }),
    ]);
    const result = await writeToGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/big.md", "перезапись", "update", {}, SHA);
    expect(result).toMatchObject({ success: false, reason: "closed_to_platform" });
    expect(calls.some(call => call.url.endsWith(`/git/blobs/${SHA}`))).toBe(true);
    expect(calls.some(call => call.method === "PUT")).toBe(false);
  });

  it("still writes an open file, including one that gets the flag now (the owner closing it)", async () => {
    const calls = queuedFetch([
      ...installationTokenResponses(),
      responseJson({ sha: SHA, content: encode("# Открытая заметка\n"), encoding: "base64" }),
      responseJson({ content: { sha: "d".repeat(40), html_url: "https://github.com/x" } }),
    ]);
    const result = await writeToGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/idea.md", CLOSED, "close it", {}, SHA);
    expect(result.success).toBe(true);
    expect(calls.filter(call => call.method === "PUT")).toHaveLength(1);
  });

  it("refuses to delete a closed file", async () => {
    queryQueue.push([{ id: 17, index_generation: 3 }]);
    const { request, dependencies } = githubDependencies([{ ok: true, json: async () => ({ sha: SHA, content: encode(CLOSED), encoding: "base64" }) }]);
    const result = await deleteFromGitHub(ENV, ctx(), "DS-my-strategy", "notes/private.md", "delete", SHA, dependencies);
    expect(result).toMatchObject({ success: false, reason: "closed_to_platform" });
    expect(request).toHaveBeenCalledTimes(1); // the read only, no DELETE
  });

  it("neither writes nor deletes when GitHub's answer carries no content to check", async () => {
    const calls = queuedFetch([...installationTokenResponses(), responseJson({ sha: SHA })]);
    const written = await writeToGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/x.md", "y", "update", {}, SHA);
    expect(written).toMatchObject({ success: false, reason: "existence_check_unavailable" });
    expect(calls.some(call => call.method === "PUT")).toBe(false);
    queryQueue.push([{ id: 17, index_generation: 3 }]);
    const { request, dependencies } = githubDependencies([{ ok: true, json: async () => ({ sha: SHA }) }]);
    const deleted = await deleteFromGitHub(ENV, ctx(), "DS-my-strategy", "notes/x.md", "delete", SHA, dependencies);
    expect(deleted.success).toBe(false);
    expect(request).toHaveBeenCalledTimes(1); // no DELETE
  });

  it("does not write when the blob of a large file answers with broken JSON", async () => {
    const calls = queuedFetch([
      ...installationTokenResponses(),
      responseJson({ sha: SHA, content: "", encoding: "none" }),
      new Response("not json", { status: 200 }),
    ]);
    const result = await writeToGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/big.md", "y", "update", {}, SHA);
    expect(result).toMatchObject({ success: false, reason: "existence_check_unavailable" });
    expect(calls.some(call => call.method === "PUT")).toBe(false);
  });

  it("still writes over an empty file", async () => {
    const calls = queuedFetch([
      ...installationTokenResponses(),
      responseJson({ sha: SHA, content: "", encoding: "base64" }),
      responseJson({ content: { sha: "d".repeat(40), html_url: "https://github.com/x" } }),
    ]);
    const result = await writeToGitHub(ENV_WITH_APP, ctx(), "DS-my-strategy", "notes/empty.md", "текст", "fill", {}, SHA);
    expect(result.success).toBe(true);
    expect(calls.filter(call => call.method === "PUT")).toHaveLength(1);
  });

  it("does not delete a file whose current version cannot be read", async () => {
    queryQueue.push([{ id: 17, index_generation: 3 }]);
    const { request, dependencies } = githubDependencies([{ ok: true, json: async () => ({ sha: SHA, content: "", encoding: "none" }) }, { ok: false }]);
    const result = await deleteFromGitHub(ENV, ctx(), "DS-my-strategy", "notes/big.md", "delete", SHA, dependencies);
    expect(result.success).toBe(false);
    expect(request).toHaveBeenCalledTimes(2); // contents, then the blob; no DELETE
  });
});
