// WP-602 F18: plan snapshot proof for week_plan_revised. GitHub is a URL-routed fetch stub;
// the source context and the repository lease are injected, so no database or App key is needed.

import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { ReadFailure } from "../read-failure.js";
import { defaultPlanSnapshotDependencies, personalPlanSnapshot, personalWeekResultProof, type PlanSnapshotDependencies } from "./plan-snapshot.js";
import { getInstallationToken, resolveUserContext, type PersonalEnv, type UserContext, type UserSource } from "./personal.js";

// Only the default wiring test uses these; every other test injects its own dependencies.
vi.mock("./personal.js", () => ({
  getInstallationToken: vi.fn(async () => "ghs_from_app"),
  resolveUserContext: vi.fn(async () => ({ userId: null, sources: [], sourceNames: [] })),
}));

const USER_ID = "11111111-1111-1111-1111-111111111111";
const OWNER = "TserenTserenov";
const REPO = "DS-my-strategy";
const API = `https://api.github.com/repos/${OWNER}/${REPO}`;
const PATH = "current/WeekPlan W52 2026.md";
const FILE_NAME = "WeekPlan W52 2026.md";
const COMMIT = "1".repeat(40);
const HEAD = "2".repeat(40);
// Tree SHAs of current/ at the commit and at the head.
const DIR_AT_COMMIT = "a".repeat(40);
const DIR_AT_HEAD = "b".repeat(40);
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

const PLAN_ENTRY = { path: FILE_NAME, mode: "100644", type: "blob", sha: PLAN_BLOB_SHA, size: PLAN_BYTES.length };

function tree(entries: unknown[], truncated = false): Response {
  return json({ tree: entries, truncated });
}

function planDirectory(): Response {
  return tree([PLAN_ENTRY, { path: "notes.md", mode: "100644", type: "blob", sha: "c".repeat(40), size: 3 }]);
}

function rootTree(directorySha: string): Response {
  return tree([{ path: "README.md", mode: "100644", type: "blob", sha: "d".repeat(40), size: 9 },
    { path: "current", mode: "040000", type: "tree", sha: directorySha }]);
}

/** Routes for a plan that is unchanged from COMMIT to HEAD on the default branch. */
function currentPlanRoutes(): Record<string, Route> {
  return {
    [API]: json({ id: 501, full_name: `${OWNER}/${REPO}`, default_branch: "main" }),
    [`${API}/branches/main`]: json({ name: "main", commit: { sha: HEAD } }),
    [`${API}/compare/${COMMIT}...${HEAD}?per_page=1`]: json({ status: "ahead", ahead_by: 1, behind_by: 0 }),
    [`${API}/git/trees/${COMMIT}`]: rootTree(DIR_AT_COMMIT),
    [`${API}/git/trees/${DIR_AT_COMMIT}`]: planDirectory(),
    [`${API}/git/trees/${HEAD}`]: rootTree(DIR_AT_HEAD),
    [`${API}/git/trees/${DIR_AT_HEAD}`]: planDirectory(),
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

describe("personalWeekResultProof (WP-602 F18 pilot)", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-22T13:00:00Z") }); });
  afterEach(() => { vi.useRealTimers(); });

  const task = `- **Главное дело:** Слить https://github.com/${OWNER}/${REPO}/pull/45`;
  const plan = `# WeekPlan W52\r\n\r\n${task}\r\n`;
  const mergedAt = "2026-12-22T12:05:00Z";
  const planTime = "2026-12-21T09:00:00Z";
  const PR_HEAD = "7".repeat(40), TRIAL = "8".repeat(40), TARGET = "9".repeat(40), MERGE = "6".repeat(40);
  const historyUrl = (page = 1) => `${API}/commits?sha=main&author=${OWNER}&committer=web-flow&since=2026-12-20T09%3A00%3A00.000Z&per_page=100&page=${page}`;
  /** A merge GitHub made with its button, as the commit list returns it. */
  const mergeCommit = {
    sha: MERGE, parents: [{ sha: TARGET }, { sha: PR_HEAD }], author: { id: 33 }, committer: { id: 19864447 },
    commit: { committer: { date: mergedAt }, verification: { verified: true } },
  };
  const activityUrl = (cursor?: string) => `${API}/activity?ref=refs%2Fheads%2Fmain&activity_type=pr_merge&actor=${OWNER}&time_period=quarter&per_page=100${cursor ? `&after=${cursor}` : ""}`;
  /** GitHub's record that a pull request merge moved the branch to `after`. */
  const branchMerge = (after: string, timestamp = mergedAt) => ({ ref: "refs/heads/main", activity_type: "pr_merge", after, timestamp });
  const activityPage = (entries: unknown[], cursor: string) => () => new Response(JSON.stringify(entries), { headers: {
    "content-type": "application/json", link: `<${API}/activity?before=x>; rel="prev", <https://api.github.com/repositories/501/activity?per_page=100&after=${cursor}>; rel="next"` } });
  const merged: Record<string, Route> = {
    [historyUrl()]: json([mergeCommit]),
    [activityUrl()]: json([branchMerge(MERGE)]),
    [`${API}/commits/${MERGE}?per_page=1`]: json({ parents: mergeCommit.parents, files: [{ filename: "a.md" }] }),
  };
  const open: Record<string, Route> = {
    [`${API}/git/ref/pull/45/merge`]: json({ object: { sha: TRIAL } }),
    [`${API}/commits/${TRIAL}?per_page=1`]: json({ parents: [{ sha: TARGET }, { sha: PR_HEAD }], files: [{ filename: "a.md" }] }),
    [`${API}/compare/${TARGET}...${HEAD}?per_page=1`]: json({ status: "ahead" }),
  };
  const history = (...commits: unknown[]) => ({ ...merged, [historyUrl()]: json(commits) });
  const readsPullRequest = () => calls.some(call => call.url.includes("/pull"));

  function proofRoutes(content = plan, pull: Record<string, Route> = merged) {
    const bytes = new TextEncoder().encode(content);
    const blob = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    const snapshot_sha256 = createHash("sha256").update(bytes).digest("hex");
    stubGitHub({
      [API]: json({ id: 501, default_branch: "main", owner: { id: 33, login: OWNER, type: "User" } }),
      [`${API}/git/commits/${COMMIT}`]: json({ sha: COMMIT, committer: { date: planTime } }),
      [`${API}/branches/main`]: json({ commit: { sha: HEAD } }),
      [`${API}/git/trees/${COMMIT}`]: rootTree(DIR_AT_COMMIT),
      [`${API}/git/trees/${DIR_AT_COMMIT}`]: tree([{ ...PLAN_ENTRY, size: bytes.length, sha: blob }]),
      [`${API}/git/blobs/${blob}`]: json({ sha: blob, encoding: "base64", size: bytes.length, content: base64(bytes) }),
      [`${API}/git/ref/pull/45/head`]: json({ object: { sha: PR_HEAD } }),
      [historyUrl()]: json([]),
      ...pull,
    });
    return { ...ARGS, snapshot_sha256 };
  }

  it("finds the owner's merge in the history without the Pull requests API", async () => {
    const args = proofRoutes();
    expect(await personalWeekResultProof(USER_ID, args, deps())).toEqual({
      ok: true, ...args, repository_id: 501, pull_request_id: 45, pull_request_number: 45, merged_at: mergedAt, merge_commit: MERGE,
    });
    expect(calls.some(call => call.url.includes("/pulls"))).toBe(false);
    expect(calls.some(call => call.url.includes("/branches/"))).toBe(false);
    expect(release).toHaveBeenCalledOnce();
  });

  it.each(["\n", "\r\n"])("accepts the weekly plan template with frontmatter and %j endings", async eol => {
    // Frontmatter and heading follow the participant template (seed/strategy/current/WeekPlan W1.md).
    const content = ["---", "type: week-plan", "week: W1", "status: draft", "agent: Стратег",
      "---", "", "# WeekPlan W1", "", task, "", "**Фокус:** пример", ""].join(eol);
    const args = proofRoutes(content);
    expect(await personalWeekResultProof(USER_ID, args, deps())).toMatchObject({
      ok: true, snapshot_sha256: args.snapshot_sha256, pull_request_number: 45,
    });
  });

  it.each([
    ["unterminated frontmatter", `---\ntype: week-plan\n${plan}`],
    ["frontmatter text", `---\nexample: |\n  # WeekPlan W52\n  ${task}\n---\n\n# WeekPlan W52\n\n- Другой пункт`],
  ])("rejects a marker in %s without looking up the pull request", async (_, content) => {
    expect(await personalWeekResultProof(USER_ID, proofRoutes(content), deps()))
      .toEqual({ ok: false, reason: "main_task_unresolved" });
    expect(readsPullRequest()).toBe(false);
  });

  it("preflights the marked task and readable open PR without certifying a result", async () => {
    const args = proofRoutes(plan, open);
    expect(await personalWeekResultProof(USER_ID, args, deps())).toEqual({
      ok: false, reason: "result_pending", repo: REPO, repository_id: 501, pull_request_number: 45, default_branch: "main",
    });
  });

  it.each([
    [false, "merge_commits_disabled"],
    [true, "result_pending"],
  ])("answers before the merge when GitHub shows allow_merge_commit = %s", async (allowed, reason) => {
    const repository = json({ id: 501, default_branch: "main", allow_merge_commit: allowed, owner: { id: 33, login: OWNER, type: "User" } });
    expect(await personalWeekResultProof(USER_ID, proofRoutes(plan, { ...open, [API]: repository }), deps())).toMatchObject({ ok: false, reason });
  });

  it("does not count a pull request merged into another branch that reached main later", async () => {
    // main moved to the later merge of that branch; the merge of the PR itself is only in its history.
    const later = "5".repeat(40);
    for (const entries of [[branchMerge(later)], []]) {
      expect(await personalWeekResultProof(USER_ID, proofRoutes(plan, { ...merged, [activityUrl()]: json(entries) }), deps()))
        .toEqual({ ok: false, reason: "merge_target_unconfirmed" });
    }
  });

  it.each([
    ["a push that moved main to the merge", { activity_type: "push" }],
    ["a merge that moved another branch", { ref: "refs/heads/dev" }],
  ])("does not take %s for a merge into main", async (_, change) => {
    const args = proofRoutes(plan, { ...merged, [activityUrl()]: json([{ ...branchMerge(MERGE), ...change }]) });
    expect(await personalWeekResultProof(USER_ID, args, deps())).toEqual({ ok: false, reason: "merge_target_unconfirmed" });
  });

  it("takes the direct merge when the same head was also merged into another branch", async () => {
    const aside = { ...mergeCommit, sha: "5".repeat(40) };
    expect(await personalWeekResultProof(USER_ID, proofRoutes(plan, history(aside, mergeCommit)), deps()))
      .toMatchObject({ ok: true, merge_commit: MERGE });
  });

  it("follows the activity log to the merge and stops once it is past the merge time", async () => {
    const later = branchMerge("5".repeat(40), "2026-12-22T12:50:00Z");
    const found = { ...merged, [activityUrl()]: activityPage([later], "c1"), [activityUrl("c1")]: json([branchMerge(MERGE)]) };
    expect(await personalWeekResultProof(USER_ID, proofRoutes(plan, found), deps())).toMatchObject({ ok: true });
    const past = { ...merged, [activityUrl()]: activityPage([branchMerge("5".repeat(40), "2026-12-20T00:00:00Z")], "c1") };
    expect(await personalWeekResultProof(USER_ID, proofRoutes(plan, past), deps())).toEqual({ ok: false, reason: "merge_target_unconfirmed" });
    expect(calls.some(call => call.url === activityUrl("c1"))).toBe(false);
  });

  it("answers unavailable, not a refusal, when the activity log cannot be read", async () => {
    for (const status of [403, 404, 500]) {
      const args = proofRoutes(plan, { ...merged, [activityUrl()]: () => json({ message: "no" }, status) });
      expect(await personalWeekResultProof(USER_ID, args, deps())).toEqual({ ok: false, reason: "unavailable" });
    }
  });

  it("logs why GitHub refused the pull request, without naming the plan or the repository", async () => {
    const args = proofRoutes();
    const routed = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).includes("/git/ref/pull/") ? json({ message: "Resource not accessible by integration" }, 403) : routed(input, init)));
    expect(await personalWeekResultProof(USER_ID, args, deps())).toEqual({ ok: false, reason: "unavailable" });
    const lines = vi.mocked(console.info).mock.calls.map(call => String(call[0]));
    expect(lines.map(line => JSON.parse(line))).toEqual([expect.objectContaining({
      event: "week_result_proof", outcome: "unavailable", failure: "dependency_access_denied", stage: "github_content", status: 403,
    })]);
    for (const secret of [PATH, REPO, OWNER, TOKEN, USER_ID, COMMIT]) expect(lines[0]).not.toContain(secret);
  });

  it("reports a misplaced marker before looking up the open PR", async () => {
    const args = proofRoutes(plan.replace(task, `**Фокус:** пример\n\n${task}`));
    expect(await personalWeekResultProof(USER_ID, args, deps()))
      .toEqual({ ok: false, reason: "main_task_unresolved" });
    expect(readsPullRequest()).toBe(false);
  });

  it("refuses a different snapshot before looking up the pull request", async () => {
    const args = { ...proofRoutes(), snapshot_sha256: PLAN_SHA256 };
    expect(await personalWeekResultProof(USER_ID, args, deps())).toEqual({ ok: false, reason: "snapshot_mismatch" });
    expect(readsPullRequest()).toBe(false);
  });

  it.each([
    ["markdown example", `# WeekPlan W52\n\n\x60\x60\x60\n${task}\n\x60\x60\x60`],
    ["another repository", plan.replace(REPO, "other-repo")],
  ])("ignores a main task inside or pointing to %s", async (_, content) => {
    expect(await personalWeekResultProof(USER_ID, proofRoutes(content), deps()))
      .toEqual({ ok: false, reason: "main_task_unresolved" });
    expect(readsPullRequest()).toBe(false);
  });

  it.each([
    ["merged by another account", { ...mergeCommit, author: { id: 34 } }],
    ["not committed by GitHub", { ...mergeCommit, committer: { id: 33 } }],
    ["not signed by GitHub", { ...mergeCommit, commit: { ...mergeCommit.commit, verification: { verified: false } } }],
    ["a merge of another pull request", { ...mergeCommit, parents: [{ sha: TARGET }, { sha: TRIAL }] }],
    ["a squash", { ...mergeCommit, parents: [{ sha: TARGET }] }],
  ])("does not take a commit that is %s for the result", async (_, commit) => {
    expect(await personalWeekResultProof(USER_ID, proofRoutes(plan, history(commit)), deps()))
      .toEqual({ ok: false, reason: "result_unconfirmed" });
  });

  it("finds the merge behind a full page of later merges", async () => {
    const later = Array.from({ length: 100 }, () => ({ ...mergeCommit, parents: [{ sha: TARGET }, { sha: TRIAL }] }));
    const args = proofRoutes(plan, { ...history(...later), [historyUrl(2)]: json([mergeCommit]) });
    expect(await personalWeekResultProof(USER_ID, args, deps())).toMatchObject({ ok: true, merge_commit: MERGE });
  });

  it("does not confirm a pull request that does not exist, was closed or has conflicts", async () => {
    for (const pull of [{}, { [`${API}/git/ref/pull/45/head`]: () => json({ message: "Not Found" }, 404) }] as Record<string, Route>[]) {
      expect(await personalWeekResultProof(USER_ID, proofRoutes(plan, pull), deps())).toEqual({ ok: false, reason: "result_unconfirmed" });
    }
  });

  it("warns before the merge about another target branch and about no changes", async () => {
    const elsewhere = { ...open, [`${API}/compare/${TARGET}...${HEAD}?per_page=1`]: json({ status: "diverged" }) };
    expect(await personalWeekResultProof(USER_ID, proofRoutes(plan, elsewhere), deps())).toEqual({ ok: false, reason: "wrong_target_branch" });
    const empty = { ...open, [`${API}/commits/${TRIAL}?per_page=1`]: json({ parents: [{ sha: TARGET }, { sha: PR_HEAD }], files: [] }) };
    expect(await personalWeekResultProof(USER_ID, proofRoutes(plan, empty), deps())).toEqual({ ok: false, reason: "empty_pull_request" });
  });

  it("does not judge an open pull request by a trial merge of its older head", async () => {
    const stale = { ...open, [`${API}/commits/${TRIAL}?per_page=1`]: json({ parents: [{ sha: TARGET }, { sha: MERGE }], files: [{ filename: "a.md" }] }) };
    expect(await personalWeekResultProof(USER_ID, proofRoutes(plan, stale), deps())).toEqual({ ok: false, reason: "trial_merge_outdated" });
  });

  it.each([
    ["names another pull request", "Merge pull request #50 from octo/work", { ok: false, reason: "result_unconfirmed" }],
    ["names another pull request without a branch", "Merge pull request #50 from\n\nTitle", { ok: false, reason: "result_unconfirmed" }],
    ["names this pull request", "Merge pull request #45 from octo/work", { ok: true }],
    ["was rewritten by the owner", "Weekly work", { ok: true }],
  ])("handles a shared head when the merge message %s", async (_, message, outcome) => {
    const commit = { ...mergeCommit, commit: { ...mergeCommit.commit, message } };
    expect(await personalWeekResultProof(USER_ID, proofRoutes(plan, history(commit)), deps())).toMatchObject(outcome);
  });

  it("answers unavailable when the history is longer than the search", async () => {
    const other = Array.from({ length: 100 }, () => ({ ...mergeCommit, parents: [{ sha: TARGET }, { sha: TRIAL }] }));
    const pages = Object.fromEntries([1, 2, 3, 4, 5].map(page => [historyUrl(page), json(other)]));
    expect(await personalWeekResultProof(USER_ID, proofRoutes(plan, { ...merged, ...pages }), deps()))
      .toEqual({ ok: false, reason: "unavailable" });
  });

  it("searches the whole acceptance period when the plan commit claims a future time", async () => {
    vi.setSystemTime(new Date("2027-01-04T09:00:00Z"));
    const args = proofRoutes(plan, { ...merged, [`${API}/git/commits/${COMMIT}`]: json({ committer: { date: "2027-06-01T00:00:00Z" } }) });
    expect(await personalWeekResultProof(USER_ID, args, deps())).toMatchObject({ ok: true, merge_commit: MERGE });
  });

  it("refuses a merge that changed nothing", async () => {
    const empty = { ...merged, [`${API}/commits/${MERGE}?per_page=1`]: json({ parents: mergeCommit.parents, files: [] }) };
    expect(await personalWeekResultProof(USER_ID, proofRoutes(plan, empty), deps())).toEqual({ ok: false, reason: "empty_pull_request" });
  });
});

describe("personalPlanSnapshot (WP-602 F18)", () => {
  it("proves a current snapshot and hashes the raw blob bytes (BOM and CRLF kept)", async () => {
    stubGitHub(currentPlanRoutes());
    const dependencies = deps();
    const result = await personalPlanSnapshot(USER_ID, ARGS, dependencies);

    expect(result).toEqual({
      ok: true, repo: REPO, path: PATH, commit: COMMIT, head: HEAD, repository_id: 501,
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
    // One walk (root, then current/), not one per ref.
    expect(calls.filter(call => call.url.includes("/git/trees/")).map(call => call.url))
      .toEqual([`${API}/git/trees/${COMMIT}`, `${API}/git/trees/${DIR_AT_COMMIT}`]);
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
    expect(calls.some(call => call.url.includes("/git/trees/"))).toBe(false);
  });

  describe("compare 404", () => {
    const withoutCompare = () => {
      const routes = currentPlanRoutes();
      delete routes[`${API}/compare/${COMMIT}...${HEAD}?per_page=1`];
      return routes;
    };

    it("commit_not_found when the commit itself does not exist", async () => {
      stubGitHub(withoutCompare());
      expect(await personalPlanSnapshot(USER_ID, ARGS, deps())).toEqual({ ok: false, reason: "commit_not_found" });
      expect(calls.map(call => call.url)).toContain(`${API}/git/commits/${COMMIT}`);
    });

    it("not_on_default_branch when the commit exists but shares no ancestor with the head", async () => {
      stubGitHub({ ...withoutCompare(), [`${API}/git/commits/${COMMIT}`]: json({ sha: COMMIT }) });
      expect(await personalPlanSnapshot(USER_ID, ARGS, deps())).toEqual({ ok: false, reason: "not_on_default_branch" });
    });
  });

  describe("path_not_found at the commit", () => {
    it.each<[string, unknown[]]>([
      ["the file is missing", [{ path: "notes.md", mode: "100644", type: "blob", sha: "c".repeat(40) }]],
      ["the path is a directory", [{ path: FILE_NAME, mode: "040000", type: "tree", sha: "e".repeat(40) }]],
      ["the path is a symlink", [{ path: FILE_NAME, mode: "120000", type: "blob", sha: "e".repeat(40), size: 12 }]],
      ["the path is a submodule", [{ path: FILE_NAME, mode: "160000", type: "commit", sha: "e".repeat(40) }]],
    ])("when %s", async (_case, entries) => {
      stubGitHub({ ...currentPlanRoutes(), [`${API}/git/trees/${DIR_AT_COMMIT}`]: tree(entries) });
      expect(await personalPlanSnapshot(USER_ID, ARGS, deps())).toEqual({ ok: false, reason: "path_not_found" });
      expect(calls.some(call => call.url.includes("/git/blobs/"))).toBe(false);
    });

    it("when a parent directory is a file", async () => {
      stubGitHub({ ...currentPlanRoutes(), [`${API}/git/trees/${COMMIT}`]: tree([{ path: "current", mode: "100644", type: "blob", sha: "e".repeat(40) }]) });
      expect(await personalPlanSnapshot(USER_ID, ARGS, deps())).toEqual({ ok: false, reason: "path_not_found" });
      expect(calls.some(call => call.url.includes(DIR_AT_COMMIT))).toBe(false);
    });

    it("accepts an executable regular file", async () => {
      stubGitHub({ ...currentPlanRoutes(),
        [`${API}/git/trees/${DIR_AT_COMMIT}`]: tree([{ ...PLAN_ENTRY, mode: "100755" }]),
        [`${API}/git/trees/${DIR_AT_HEAD}`]: tree([{ ...PLAN_ENTRY, mode: "100755" }]) });
      expect(await personalPlanSnapshot(USER_ID, ARGS, deps())).toMatchObject({ ok: true, snapshot_sha256: PLAN_SHA256 });
    });
  });

  describe("snapshot_not_current", () => {
    it.each<[string, unknown[]]>([
      ["the head has another blob of the file", [{ ...PLAN_ENTRY, sha: "f".repeat(40) }]],
      ["the file was deleted by the head", []],
      ["the file became a symlink at the head", [{ ...PLAN_ENTRY, mode: "120000" }]],
    ])("when %s", async (_case, entries) => {
      stubGitHub({ ...currentPlanRoutes(), [`${API}/git/trees/${DIR_AT_HEAD}`]: tree(entries) });
      expect(await personalPlanSnapshot(USER_ID, ARGS, deps())).toEqual({ ok: false, reason: "snapshot_not_current" });
      expect(calls.some(call => call.url.includes("/git/blobs/"))).toBe(false);
    });
  });

  describe("unavailable", () => {
    it.each([
      ["repository", API],
      ["branch head", `${API}/branches/main`],
      ["compare", `${API}/compare/${COMMIT}...${HEAD}?per_page=1`],
      ["root tree", `${API}/git/trees/${COMMIT}`],
      ["directory tree at the head", `${API}/git/trees/${DIR_AT_HEAD}`],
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

    it("when a walked tree answers 404 mid-run (access lost, not absence)", async () => {
      const routes = currentPlanRoutes();
      delete routes[`${API}/git/trees/${DIR_AT_COMMIT}`];
      stubGitHub(routes);
      expect(await personalPlanSnapshot(USER_ID, ARGS, deps())).toEqual({ ok: false, reason: "unavailable" });
    });

    it("when a truncated tree listing lacks the entry", async () => {
      stubGitHub({ ...currentPlanRoutes(), [`${API}/git/trees/${DIR_AT_COMMIT}`]: tree([], true) });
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
      ["a 'meta' key that is not _meta", { ...ARGS, meta: {} }],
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

    it("accepts and ignores _meta", async () => {
      stubGitHub(currentPlanRoutes());
      const result = await personalPlanSnapshot(USER_ID, { ...ARGS, _meta: { agent_id: "claude-code" } }, deps());
      expect(result).toMatchObject({ ok: true, snapshot_sha256: PLAN_SHA256 });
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

describe("defaultPlanSnapshotDependencies (WP-602 F18)", () => {
  const env: PersonalEnv = { GITHUB_APP_ID: "app-1" };

  it("mints a read-only token narrowed to the source's repository", async () => {
    const lease = await defaultPlanSnapshotDependencies(env).lease(context(), source(), new AbortController().signal);
    expect(lease?.token).toBe("ghs_from_app");
    expect(getInstallationToken).toHaveBeenCalledWith(env, USER_ID, source().githubOwner, REPO, expect.any(Function), "read");
  });

  it("resolves sources including those whose index is being rebuilt", async () => {
    await defaultPlanSnapshotDependencies(env).resolveContext(USER_ID);
    expect(resolveUserContext).toHaveBeenCalledWith(env, USER_ID, { includeReindexing: true });
  });
});
