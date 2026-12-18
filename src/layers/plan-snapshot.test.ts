// WP-602 F18: plan snapshot proof for week_plan_revised. GitHub is a URL-routed fetch stub;
// the source context and the repository lease are injected, so no database or App key is needed.

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { ReadFailure } from "../read-failure.js";
import { personalPlanSnapshot, type PlanSnapshotDependencies } from "./plan-snapshot.js";
import type { UserContext, UserSource } from "./personal.js";

const USER_ID = "11111111-1111-1111-1111-111111111111";
const OWNER = "TserenTserenov";
const REPO = "DS-my-strategy";
const API = `https://api.github.com/repos/${OWNER}/${REPO}`;
const PATH = "current/WeekPlan W52 2026.md";
const ENCODED_PATH = "current/WeekPlan%20W52%202026.md";
const COMMIT = "1".repeat(40);
const HEAD = "2".repeat(40);
const TOKEN = "ghs_installation_token_value";

// UTF-8 BOM + CRLF line endings: the proof must hash these bytes, not a decoded/normalized text.
// Expected values computed independently (Python hashlib) for exactly these 29 bytes.
const PLAN_BYTES = new TextEncoder().encode("\ufeff# WeekPlan W52\r\n\r\n- item\r\n");
const PLAN_BLOB_SHA = "eb5c6af9abc1da62afcabe59f88fe2862afea86c";
const PLAN_SHA256 = "c5606c9ac1b0ea02065a75461e688627a2e7f5802e14e128f48a9df6987c99a9";
// sha256 of the same text with LF and without BOM — what a text-decoding implementation would hash.
const NORMALIZED_TEXT_SHA256 = "881867ec92301f24878e267cb04a81ad7f4ca17e330ffaa1373686f2ff5bfc2e";

function source(overrides: Partial<UserSource> = {}): UserSource {
  return { source: REPO, githubOwner: OWNER, githubRepo: REPO, pathPrefix: "", sourceType: "ds", ...overrides };
}

function context(sources: UserSource[] = [source()]): UserContext {
  return { userId: USER_ID, sources, sourceNames: sources.map(s => s.source) };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function base64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

type Route = Response | (() => Response | Promise<Response>);

/** Routes for a plan that is unchanged from COMMIT to HEAD on the default branch. */
function currentPlanRoutes(): Record<string, Route> {
  return {
    [API]: json({ id: 501, full_name: `${OWNER}/${REPO}`, default_branch: "main" }),
    [`${API}/branches/main`]: json({ name: "main", commit: { sha: HEAD } }),
    [`${API}/compare/${COMMIT}...${HEAD}?per_page=1`]: json({ status: "ahead", ahead_by: 1, behind_by: 0 }),
    [`${API}/contents/${ENCODED_PATH}?ref=${COMMIT}`]: json({ type: "file", sha: PLAN_BLOB_SHA, size: PLAN_BYTES.length }),
    [`${API}/contents/${ENCODED_PATH}?ref=${HEAD}`]: json({ type: "file", sha: PLAN_BLOB_SHA, size: PLAN_BYTES.length }),
    [`${API}/git/blobs/${PLAN_BLOB_SHA}`]: json({ sha: PLAN_BLOB_SHA, encoding: "base64", size: PLAN_BYTES.length,
      // GitHub wraps base64 at 60 columns; the decoder must ignore the newlines.
      content: base64(PLAN_BYTES).replace(/(.{20})/g, "$1\n") }),
  };
}

let calls: Array<{ url: string; method: string; authorization: string | null }>;

function stubGitHub(routes: Record<string, Route>) {
  calls = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? "GET", authorization: new Headers(init?.headers).get("authorization") });
    const route = routes[url];
    if (!route) return json({ message: "Not Found" }, 404);
    return typeof route === "function" ? route() : route.clone();
  }));
}

let release: Mock<() => Promise<void>>;

function deps(overrides: Partial<PlanSnapshotDependencies> = {}, ctx: UserContext = context()): PlanSnapshotDependencies {
  return {
    resolveContext: vi.fn(async () => ctx),
    lease: vi.fn(async () => ({ token: TOKEN, release })),
    timeoutMs: 2_000,
    ...overrides,
  };
}

const ARGS = { repo: REPO, path: PATH, commit: COMMIT };

beforeEach(() => {
  release = vi.fn(async () => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("personalPlanSnapshot (WP-602 F18)", () => {
  it("proves a current snapshot and hashes the raw blob bytes (BOM and CRLF kept)", async () => {
    stubGitHub(currentPlanRoutes());
    const dependencies = deps();
    const result = await personalPlanSnapshot(USER_ID, ARGS, dependencies);

    expect(result).toEqual({
      ok: true, repo: REPO, path: PATH, commit: COMMIT, head: HEAD,
      blob_sha: PLAN_BLOB_SHA, snapshot_sha256: PLAN_SHA256,
    });
    expect(PLAN_SHA256).not.toBe(NORMALIZED_TEXT_SHA256);
    expect(dependencies.resolveContext).toHaveBeenCalledWith(USER_ID);
    expect(release).toHaveBeenCalledOnce();
    // Read-only, always with the narrowed token; the head is read exactly once.
    expect(calls.every(call => call.method === "GET" && call.authorization === `Bearer ${TOKEN}`)).toBe(true);
    expect(calls.filter(call => call.url.endsWith("/branches/main"))).toHaveLength(1);
    expect(calls.map(call => call.url)).toContain(`${API}/compare/${COMMIT}...${HEAD}?per_page=1`);
  });

  it("returns no file contents, owner login or token", async () => {
    stubGitHub(currentPlanRoutes());
    const text = JSON.stringify(await personalPlanSnapshot(USER_ID, ARGS, deps()));
    expect(text).not.toContain(OWNER);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain("WeekPlan W52\\r\\n");
    expect(text).not.toContain(base64(PLAN_BYTES).slice(0, 16));
  });

  it("logs only reason codes, never the path, repository or token", async () => {
    stubGitHub(currentPlanRoutes());
    await personalPlanSnapshot(USER_ID, ARGS, deps());
    stubGitHub({ ...currentPlanRoutes(), [`${API}/branches/main`]: json({ message: "boom" }, 502) });
    await personalPlanSnapshot(USER_ID, ARGS, deps());
    const logged = vi.mocked(console.info).mock.calls.map(call => String(call[0]));
    expect(logged.map(line => JSON.parse(line).outcome)).toEqual(["ok", "unavailable"]);
    for (const line of logged) {
      for (const secret of [PATH, "WeekPlan", REPO, OWNER, TOKEN, USER_ID, COMMIT]) expect(line).not.toContain(secret);
    }
  });

  it("skips the compare and the second read when the commit is the head", async () => {
    stubGitHub({ ...currentPlanRoutes(), [`${API}/branches/main`]: json({ commit: { sha: COMMIT } }) });
    const result = await personalPlanSnapshot(USER_ID, ARGS, deps());
    expect(result).toMatchObject({ ok: true, commit: COMMIT, head: COMMIT, snapshot_sha256: PLAN_SHA256 });
    expect(calls.some(call => call.url.includes("/compare/"))).toBe(false);
    expect(calls.filter(call => call.url.includes("/contents/"))).toHaveLength(1);
  });

  it("matches the repository name case-insensitively and answers with the stored name", async () => {
    stubGitHub(currentPlanRoutes());
    const result = await personalPlanSnapshot(USER_ID, { ...ARGS, repo: "ds-MY-strategy" }, deps());
    expect(result).toMatchObject({ ok: true, repo: REPO });
  });

  it("accepts a path inside the source's path prefix", async () => {
    stubGitHub(currentPlanRoutes());
    const result = await personalPlanSnapshot(USER_ID, ARGS, deps({}, context([source({ pathPrefix: "current/" })])));
    expect(result).toMatchObject({ ok: true, path: PATH });
  });

  describe("not_connected", () => {
    it("when no connected source has this repository name, without touching GitHub", async () => {
      stubGitHub(currentPlanRoutes());
      const dependencies = deps({}, context([source({ source: "other", githubRepo: "other-repo" })]));
      expect(await personalPlanSnapshot(USER_ID, ARGS, dependencies)).toEqual({ ok: false, reason: "not_connected" });
      expect(dependencies.lease).not.toHaveBeenCalled();
      expect(calls).toHaveLength(0);
    });

    it("when the participant has no sources at all", async () => {
      stubGitHub(currentPlanRoutes());
      expect(await personalPlanSnapshot(USER_ID, ARGS, deps({}, context([])))).toEqual({ ok: false, reason: "not_connected" });
    });

    it("when the path lies outside the source's path prefix", async () => {
      stubGitHub(currentPlanRoutes());
      const dependencies = deps({}, context([source({ pathPrefix: "docs" })]));
      expect(await personalPlanSnapshot(USER_ID, ARGS, dependencies)).toEqual({ ok: false, reason: "not_connected" });
      expect(calls).toHaveLength(0);
    });

    it("when a team lease's repository ID no longer matches the repository under that name", async () => {
      stubGitHub(currentPlanRoutes());
      const dependencies = deps({ lease: vi.fn(async () => ({ token: TOKEN, repositoryId: 999, release })) });
      expect(await personalPlanSnapshot(USER_ID, ARGS, dependencies)).toEqual({ ok: false, reason: "not_connected" });
      expect(release).toHaveBeenCalledOnce();
    });
  });

  it("ambiguous_source when two owners' repositories share the name", async () => {
    stubGitHub(currentPlanRoutes());
    const dependencies = deps({}, context([source(), source({ source: "MimEcoSys/DS-my-strategy", githubOwner: "MimEcoSys" })]));
    expect(await personalPlanSnapshot(USER_ID, ARGS, dependencies)).toEqual({ ok: false, reason: "ambiguous_source" });
    expect(calls).toHaveLength(0);
  });

  it("does not call two sources of one repository ambiguous", async () => {
    stubGitHub(currentPlanRoutes());
    const dependencies = deps({}, context([source({ source: "a", pathPrefix: "docs" }), source({ source: "b", pathPrefix: "current" })]));
    expect(await personalPlanSnapshot(USER_ID, ARGS, dependencies)).toMatchObject({ ok: true });
    expect(dependencies.lease).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ source: "b" }), expect.anything());
  });

  it.each(["behind", "diverged"])("not_on_default_branch when the commit is %s the head", async status => {
    stubGitHub({ ...currentPlanRoutes(), [`${API}/compare/${COMMIT}...${HEAD}?per_page=1`]: json({ status }) });
    expect(await personalPlanSnapshot(USER_ID, ARGS, deps())).toEqual({ ok: false, reason: "not_on_default_branch" });
    expect(calls.some(call => call.url.includes("/contents/"))).toBe(false);
  });

  it("commit_not_found when the compare answers 404", async () => {
    const routes = currentPlanRoutes();
    delete routes[`${API}/compare/${COMMIT}...${HEAD}?per_page=1`];
    stubGitHub(routes);
    expect(await personalPlanSnapshot(USER_ID, ARGS, deps())).toEqual({ ok: false, reason: "commit_not_found" });
  });

  it("path_not_found when the file is missing at the commit", async () => {
    const routes = currentPlanRoutes();
    delete routes[`${API}/contents/${ENCODED_PATH}?ref=${COMMIT}`];
    stubGitHub(routes);
    expect(await personalPlanSnapshot(USER_ID, ARGS, deps())).toEqual({ ok: false, reason: "path_not_found" });
    expect(calls.some(call => call.url.includes("/git/blobs/"))).toBe(false);
  });

  it("path_not_found when the path is a directory at the commit", async () => {
    stubGitHub({ ...currentPlanRoutes(), [`${API}/contents/${ENCODED_PATH}?ref=${COMMIT}`]: json([{ type: "file", name: "x.md" }]) });
    expect(await personalPlanSnapshot(USER_ID, ARGS, deps())).toEqual({ ok: false, reason: "path_not_found" });
  });

  it("snapshot_not_current when the head has another blob of the file", async () => {
    stubGitHub({ ...currentPlanRoutes(), [`${API}/contents/${ENCODED_PATH}?ref=${HEAD}`]: json({ type: "file", sha: "f".repeat(40), size: 10 }) });
    expect(await personalPlanSnapshot(USER_ID, ARGS, deps())).toEqual({ ok: false, reason: "snapshot_not_current" });
    expect(calls.some(call => call.url.includes("/git/blobs/"))).toBe(false);
  });

  it("snapshot_not_current when the file was deleted by the head", async () => {
    const routes = currentPlanRoutes();
    delete routes[`${API}/contents/${ENCODED_PATH}?ref=${HEAD}`];
    stubGitHub(routes);
    expect(await personalPlanSnapshot(USER_ID, ARGS, deps())).toEqual({ ok: false, reason: "snapshot_not_current" });
  });

  describe("unavailable", () => {
    it.each([
      ["repository", API],
      ["branch head", `${API}/branches/main`],
      ["compare", `${API}/compare/${COMMIT}...${HEAD}?per_page=1`],
      ["contents", `${API}/contents/${ENCODED_PATH}?ref=${COMMIT}`],
      ["blob", `${API}/git/blobs/${PLAN_BLOB_SHA}`],
    ])("on a GitHub 5xx from the %s read", async (_stage, url) => {
      stubGitHub({ ...currentPlanRoutes(), [url]: json({ message: "Server Error" }, 503) });
      expect(await personalPlanSnapshot(USER_ID, ARGS, deps())).toEqual({ ok: false, reason: "unavailable" });
      expect(release).toHaveBeenCalledOnce();
    });

    it("on a network error", async () => {
      stubGitHub({ ...currentPlanRoutes(), [`${API}/branches/main`]: () => { throw new TypeError("network down"); } });
      expect(await personalPlanSnapshot(USER_ID, ARGS, deps())).toEqual({ ok: false, reason: "unavailable" });
    });

    it("on a timeout", async () => {
      stubGitHub({ ...currentPlanRoutes(), [`${API}/branches/main`]: () => new Promise<Response>(() => {}) });
      const started = Date.now();
      expect(await personalPlanSnapshot(USER_ID, ARGS, deps({ timeoutMs: 50 }))).toEqual({ ok: false, reason: "unavailable" });
      expect(Date.now() - started).toBeLessThan(1_000);
      const logged = JSON.parse(String(vi.mocked(console.info).mock.calls.at(-1)?.[0]));
      expect(logged).toMatchObject({ outcome: "unavailable", failure: "dependency_timeout" });
    });

    it("when the GitHub connection cannot be confirmed (no lease)", async () => {
      stubGitHub(currentPlanRoutes());
      expect(await personalPlanSnapshot(USER_ID, ARGS, deps({ lease: vi.fn(async () => null) })))
        .toEqual({ ok: false, reason: "unavailable" });
      expect(calls).toHaveLength(0);
    });

    it("when the source lookup itself fails", async () => {
      stubGitHub(currentPlanRoutes());
      const failing = deps({ resolveContext: vi.fn(async () => { throw new ReadFailure("source_context_unavailable", "context"); }) });
      expect(await personalPlanSnapshot(USER_ID, ARGS, failing)).toEqual({ ok: false, reason: "unavailable" });
    });

    it("when the blob bytes are not the blob GitHub named", async () => {
      stubGitHub({ ...currentPlanRoutes(), [`${API}/git/blobs/${PLAN_BLOB_SHA}`]: json({ encoding: "base64", content: base64(new TextEncoder().encode("other")) }) });
      expect(await personalPlanSnapshot(USER_ID, ARGS, deps())).toEqual({ ok: false, reason: "unavailable" });
    });

    it("on an unknown compare status", async () => {
      stubGitHub({ ...currentPlanRoutes(), [`${API}/compare/${COMMIT}...${HEAD}?per_page=1`]: json({ status: "weird" }) });
      expect(await personalPlanSnapshot(USER_ID, ARGS, deps())).toEqual({ ok: false, reason: "unavailable" });
    });
  });

  describe("invalid_arguments", () => {
    it.each<[string, unknown]>([
      ["a short commit", { ...ARGS, commit: "abc1234" }],
      ["an uppercase commit", { ...ARGS, commit: "A".repeat(40) }],
      ["a 64-char commit", { ...ARGS, commit: "1".repeat(64) }],
      ["a '..' segment", { ...ARGS, path: "current/../secrets.md" }],
      ["a '.' segment", { ...ARGS, path: "./current/plan.md" }],
      ["an empty segment", { ...ARGS, path: "current//plan.md" }],
      ["a leading slash", { ...ARGS, path: "/current/plan.md" }],
      ["a trailing slash", { ...ARGS, path: "current/" }],
      ["a backslash", { ...ARGS, path: "current\\plan.md" }],
      ["a control character", { ...ARGS, path: "current/plan\n.md" }],
      ["an empty path", { ...ARGS, path: "" }],
      ["a path over 300 chars", { ...ARGS, path: "a".repeat(301) }],
      ["an owner/repo form", { ...ARGS, repo: `${OWNER}/${REPO}` }],
      ["a repo with spaces", { ...ARGS, repo: "DS my strategy" }],
      ["a '..' repo", { ...ARGS, repo: ".." }],
      ["a repo over 100 chars", { ...ARGS, repo: "r".repeat(101) }],
      ["a missing commit", { repo: REPO, path: PATH }],
      ["a non-string path", { ...ARGS, path: 42 }],
      ["an extra property", { ...ARGS, owner: OWNER }],
      ["an account in arguments", { ...ARGS, user_id: "someone-else" }],
      ["not an object", "repo=DS-my-strategy"],
      ["an array", [REPO, PATH, COMMIT]],
    ])("rejects %s before any lookup", async (_case, args) => {
      stubGitHub(currentPlanRoutes());
      const dependencies = deps();
      expect(await personalPlanSnapshot(USER_ID, args, dependencies)).toEqual({ ok: false, reason: "invalid_arguments" });
      expect(dependencies.resolveContext).not.toHaveBeenCalled();
      expect(calls).toHaveLength(0);
    });

    it("accepts a path of exactly 300 chars with spaces", async () => {
      const path = `current/${"x ".repeat(144)}x.md`;
      expect(path).toHaveLength(300);
      stubGitHub({});
      const result = await personalPlanSnapshot(USER_ID, { ...ARGS, path }, deps());
      // The stub knows no such repository, so the run stops at GitHub, past validation.
      expect(result).toEqual({ ok: false, reason: "unavailable" });
      expect(calls.length).toBeGreaterThan(0);
    });
  });
});
