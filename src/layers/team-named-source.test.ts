// WP-604: a team repository named explicitly is usable without a manual connect.
import { beforeEach, describe, expect, it, vi } from "vitest";

let sqlTexts: string[] = [];
let recorded: unknown[] = [];
let existing: unknown[] = [];

vi.mock("@neondatabase/serverless", () => ({ neon: vi.fn(() => {
  const sql = ((strings: TemplateStringsArray) => {
    const text = strings.join("?");
    sqlTexts.push(text);
    return Promise.resolve(text.includes("AS indexed") ? existing : text.includes("UNION ALL") ? recorded : []);
  }) as unknown as { unsafe: (v: string) => string; transaction: (q: Promise<unknown>[]) => Promise<unknown[]> };
  sql.unsafe = value => value;
  sql.transaction = queries => Promise.all(queries);
  return sql;
}) }));

const discoverTeamBinding = vi.hoisted(() => vi.fn());
vi.mock("./team-github.js", async importOriginal => ({
  ...(await importOriginal<typeof import("./team-github.js")>()),
  discoverTeamBinding,
  issueTeamToken: vi.fn(async () => ({ token: "t", repositoryId: 77, repository: "acme/Notes", visibility: "private", generation: 1, release: async () => true })),
}));

import { issueTeamToken } from "./team-github.js";
import { connectSource, withNamedTeamSource, type PersonalEnv, type UserContext } from "./personal.js";

const env = { DATABASE_URL: "postgres://test", GITHUB_TEAM_REPOS_ENABLED: "true" } as unknown as PersonalEnv;
const ctx: UserContext = { userId: "user-1", sources: [], sourceNames: [] };
const writes = () => sqlTexts.filter(text => /INSERT|UPDATE|DELETE/.test(text));

beforeEach(() => {
  sqlTexts = [];
  recorded = [];
  existing = [];
  discoverTeamBinding.mockReset().mockResolvedValue({ repositoryId: 77, installationId: 9, owner: "acme", repository: "Notes", generation: 1 });
});

describe("withNamedTeamSource", () => {
  it("makes a never connected repository readable for this request and stores nothing", async () => {
    const named = await withNamedTeamSource(env, ctx, "acme/notes", "read");
    expect(named?.source).toBe("acme/Notes");
    expect(named?.ctx.sourceNames).toEqual(["acme/Notes"]);
    expect(ctx.sourceNames).toEqual([]);
    expect(writes()).toEqual([]);
  });

  it.each(["read", "write"] as const)("leaves a source with an earlier record alone on %s", async access => {
    recorded = [{ source: "acme/Notes", disconnected: true }];
    expect(await withNamedTeamSource(env, ctx, "acme/notes", access)).toBeNull();
    expect(writes()).toEqual([]);
  });

  describe("own repository already connected under its short name", () => {
    const own = { source: "Notes", githubOwner: "Acme", githubRepo: "notes", pathPrefix: "", sourceType: "ds" };
    const connected: UserContext = { userId: "user-1", sources: [own], sourceNames: ["Notes"] };

    beforeEach(() => { recorded = [{ source: "Notes", disconnected: false }, { source: "Notes", disconnected: null }]; });

    it("reads live under the full name and stores nothing", async () => {
      const named = await withNamedTeamSource(env, connected, "acme/notes", "read");
      expect(named?.source).toBe("acme/Notes");
      expect(named?.ctx.sourceNames).toEqual(["Notes", "acme/Notes"]);
      expect(writes()).toEqual([]);
    });

    it("writes through the existing connection instead of adding a second one", async () => {
      const named = await withNamedTeamSource(env, connected, "acme/notes", "write");
      expect(named).toEqual({ ctx: connected, source: "Notes" });
      expect(writes()).toEqual([]);
    });

    it("stores the first connection when only the GitHub App knows the short name", async () => {
      recorded = [{ source: "Notes", disconnected: false }];
      const named = await withNamedTeamSource(env, ctx, "acme/notes", "write");
      expect(named?.source).toBe("acme/Notes");
      expect(writes().join("\n")).toContain("ON CONFLICT (user_id, source) DO NOTHING");
    });

    it.each([{ githubOwner: "other" }, { pathPrefix: "docs/" }])("is not matched by a different source %j", async change => {
      const different = { ...connected, sources: [{ ...own, ...change }] };
      expect(await withNamedTeamSource(env, different, "acme/notes", "write")).toBeNull();
    });
  });

  it("counts a search list row, which survives a purge, as an earlier record", async () => {
    await withNamedTeamSource(env, ctx, "acme/notes", "read");
    const lookup = sqlTexts.find(text => text.includes("UNION ALL"));
    expect(lookup).toContain("LOWER(source)");
  });

  it("stores nothing when GitHub refuses the person the right to write", async () => {
    vi.mocked(issueTeamToken).mockResolvedValueOnce(null);
    expect(await withNamedTeamSource(env, ctx, "acme/notes", "write")).toBeNull();
    expect(vi.mocked(issueTeamToken).mock.calls.at(-1)?.[3]).toBe("write");
    expect(writes()).toEqual([]);
  });

  it("onlyIfAbsent leaves a row that appeared meanwhile untouched", async () => {
    existing = [{ active: false, github_repository_id: 77 }];
    const result = await connectSource(env, "user-1", "acme/Notes", {}, { onlyIfAbsent: true });
    expect(result.status).toBe("error");
    expect(writes()).toEqual([]);
  });

  it("gives nothing when GitHub does not show the repository to the person", async () => {
    discoverTeamBinding.mockResolvedValue(null);
    expect(await withNamedTeamSource(env, ctx, "acme/secret", "read")).toBeNull();
    expect(sqlTexts).toEqual([]);
  });

  it.each([undefined, "", "DS-strategy", "a/b/c"])("does not ask GitHub about %s", async source => {
    expect(await withNamedTeamSource(env, ctx, source, "read")).toBeNull();
    expect(discoverTeamBinding).not.toHaveBeenCalled();
  });

  it("stores a connection without an index on the first write and never overwrites a row", async () => {
    const named = await withNamedTeamSource(env, ctx, "acme/notes", "write");
    expect(named?.source).toBe("acme/Notes");
    const stored = writes().join("\n");
    expect(stored).toContain("ON CONFLICT (user_id, source) DO NOTHING");
    expect(stored).toContain("'ready'");
    expect(stored).not.toMatch(/reindex_jobs|github_team_reindex_subscriptions|documents/);
  });
});
