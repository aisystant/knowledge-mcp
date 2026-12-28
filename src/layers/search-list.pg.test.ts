/**
 * The person's search list against a REAL PostgreSQL (WP-589 F31 slice 2, part 3; migration 043).
 *
 * Unit tests feed canned rows, so they cannot show that the SQL predicate matches the right rows,
 * that migration 043 picks the right legacy connections, or that a refused rebuild leaves nothing
 * behind. This suite runs migration 043 itself and the real functions over a `pg` adapter.
 *
 * Skipped unless SEARCH_LIST_PG_URL is set. It must point at a LOOPBACK database created for the
 * purpose: the suite DROPs and recreates schema `knowledge` there, and refuses any other host.
 *
 *   initdb -D <dir> -U postgres --auth=trust
 *   pg_ctl -D <dir> -o "-p 55461 -c listen_addresses=127.0.0.1" start
 *   createdb -h 127.0.0.1 -p 55461 -U postgres sltest
 *   npm i --no-save pg
 *   SEARCH_LIST_PG_URL=postgres://postgres@127.0.0.1:55461/sltest npx vitest run src/layers/search-list.pg.test.ts
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { reindexFiles } from "../index.js";
import { disconnectSource, personalListSources, purgeSource, resolveUserContext, withNamedTeamSource } from "./personal.js";
import { startIncrementalReindexJob, startReindexJob } from "./reindex.js";
import { listSourceStatements, searchState } from "./search-list.js";

const PG_URL = process.env.SEARCH_LIST_PG_URL;

// vi.mock is hoisted above the imports, so everything its factory needs lives in vi.hoisted.
const pgAdapter = vi.hoisted(() => {
  const holder: { pool: any } = { pool: null };

  class Raw {
    constructor(readonly text: string) {}
  }

  function build(strings: TemplateStringsArray, values: unknown[]) {
    let text = "";
    const params: unknown[] = [];
    for (let i = 0; i < strings.length; i++) {
      text += strings[i];
      if (i < values.length) {
        const value = values[i];
        if (value instanceof Raw) {
          text += value.text;
        } else {
          params.push(value);
          text += "$" + params.length;
        }
      }
    }
    return { text, params };
  }

  /** The parts of the neon() HTTP client the code uses: a lazy tagged template, sql.unsafe(), and
   *  sql.transaction([...]) as one BEGIN/COMMIT on a single connection. */
  function make() {
    const sql: any = (strings: TemplateStringsArray, ...values: unknown[]) => {
      const query = build(strings, values);
      return {
        __query: query,
        then(resolveFn: any, rejectFn: any) {
          return holder.pool.query(query.text, query.params).then((r: any) => r.rows).then(resolveFn, rejectFn);
        },
      };
    };
    sql.unsafe = (text: string) => new Raw(text);
    sql.transaction = async (queries: any[]) => {
      const client = await holder.pool.connect();
      try {
        await client.query("BEGIN");
        const out: unknown[] = [];
        for (const q of queries) out.push((await client.query(q.__query.text, q.__query.params)).rows);
        await client.query("COMMIT");
        return out;
      } catch (e) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw e;
      } finally {
        client.release();
      }
    };
    return sql;
  }
  return { holder, make };
});

vi.mock("@neondatabase/serverless", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@neondatabase/serverless")>();
  return { ...actual, neon: () => pgAdapter.make() };
});

const PERSON = "test-person-a";
// The legacy platform indexer reads KNOWLEDGE_DATABASE_URL, the personal layer DATABASE_URL: both
// point at the one test database here.
const ENV = {
  DATABASE_URL: PG_URL ?? "", KNOWLEDGE_DATABASE_URL: PG_URL ?? "",
  REINDEX_QUEUE: { send: vi.fn(), sendBatch: vi.fn() },
} as any;
const USER_SOURCES = "knowledge.user_sources";
const LIST = "knowledge.source_search_list";

const query = (text: string, params: unknown[] = []) => pgAdapter.holder.pool.query(text, params);

async function seedSource(source: string, opts: {
  active?: boolean; repositoryId?: number | null; indexState?: string; sourceType?: string;
} = {}) {
  await query(
    `INSERT INTO knowledge.user_sources
       (user_id, source, github_owner, github_repo, active, github_repository_id, index_state, source_type)
     VALUES ($1, $2, 'test-owner', $2, $3, $4, $5, $6)`,
    [PERSON, source, opts.active ?? true, opts.repositoryId ?? null, opts.indexState ?? "ready", opts.sourceType ?? "ds"],
  );
}

async function list(source: string, state: "listed" | "legacy_pending", repositoryId: number | null, dueAt: string | null = null) {
  await query(
    `INSERT INTO knowledge.source_search_list (user_id, github_repository_id, source, state, listed_at, confirmation_due_at)
     VALUES ($1, $2, $3, $4, CASE WHEN $4 = 'listed' THEN now() END, $5::timestamptz)`,
    [PERSON, repositoryId, source, state, dueAt],
  );
}

const visible = async () => (await resolveUserContext(ENV, PERSON)).sourceNames;
const count = async (table: string, source: string) =>
  Number((await query(`SELECT COUNT(*)::int AS n FROM ${table} WHERE user_id = $1 AND source = $2`, [PERSON, source])).rows[0].n);

describe.skipIf(!PG_URL)("search list on real PostgreSQL (WP-589 F31)", () => {
  beforeAll(async () => {
    const url = new URL(PG_URL ?? "");
    if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(url.hostname)) throw new Error("test databases must be loopback");
    // Optional dependency, installed with --no-save only for this probe.
    const pg = await import("pg" as string);
    // The legacy platform indexer names `user_sources` without a schema.
    pgAdapter.holder.pool = new pg.default.Pool({ connectionString: PG_URL, max: 3, options: "-c search_path=knowledge,public" });
  });

  beforeEach(async () => {
    await query(readFileSync(resolve(__dirname, "../test-support/purge-source-schema.sql"), "utf8"));
    // Columns of reindex_jobs the job starts write (migrations 022 and 026), missing in the fixture.
    await query(`ALTER TABLE knowledge.reindex_jobs ADD COLUMN generation INT, ADD COLUMN kind TEXT NOT NULL DEFAULT 'full'`);
  });

  afterAll(async () => {
    await pgAdapter.holder.pool?.end();
  });

  const migrate = () => query(readFileSync(resolve(__dirname, "../../migrations/043-source-search-list.sql"), "utf8"));

  it("migration 043 keeps today's live and suspended connections searchable as legacy, nothing else", async () => {
    await seedSource("live", { repositoryId: 1 });
    await seedSource("live-without-id");
    await seedSource("suspended", { active: false, repositoryId: 2 });
    await seedSource("suspended-mid-rebuild", { active: false, repositoryId: 3, indexState: "reindexing" });
    await seedSource("revoked", { active: false, repositoryId: 4, indexState: "failed" });
    await seedSource("template-fork", { active: false, sourceType: "platform" });
    await migrate();

    const rows = (await query(`SELECT source, state, github_repository_id, listed_at FROM ${LIST} ORDER BY source`)).rows;
    expect(rows.map((r: any) => [r.source, r.state, r.github_repository_id === null ? null : Number(r.github_repository_id)])).toEqual([
      ["live", "legacy_pending", 1],
      ["live-without-id", "legacy_pending", null],
      ["suspended", "legacy_pending", 2],
      ["suspended-mid-rebuild", "legacy_pending", 3],
    ]);
    expect(rows.every((r: any) => r.listed_at === null)).toBe(true); // no fake date of an explicit act
    expect(await visible()).toEqual(["live", "live-without-id"]); // suspended ones come back on unsuspend

    await migrate(); // re-runnable: no duplicate rows
    expect(Number((await query(`SELECT COUNT(*)::int AS n FROM ${LIST}`)).rows[0].n)).toBe(4);
  });

  it("serves only listed or not yet expired legacy sources, and never matches a listed row by name", async () => {
    await migrate();
    await seedSource("from-github-app", { repositoryId: 10 }); // created by the GitHub service, no list row
    await seedSource("listed", { repositoryId: 11 });
    await list("listed", "listed", 11);
    await seedSource("recreated-without-id"); // purged and recreated by the GitHub service, id unknown
    await list("recreated-without-id", "listed", 12);
    await seedSource("legacy-by-name");
    await list("legacy-by-name", "legacy_pending", null);
    await seedSource("legacy-due-later", { repositoryId: 13 });
    await list("legacy-due-later", "legacy_pending", 13, "2999-01-01T00:00:00Z");
    await seedSource("legacy-expired", { repositoryId: 14 });
    await list("legacy-expired", "legacy_pending", 14, "2000-01-01T00:00:00Z");
    await seedSource("listed-but-suspended", { active: false, repositoryId: 15 });
    await list("listed-but-suspended", "listed", 15);
    await seedSource("other-repository-same-name", { repositoryId: 16 });
    await list("other-repository-same-name", "listed", 99);

    expect(await visible()).toEqual(["legacy-by-name", "legacy-due-later", "listed"]);
    expect(await searchState(pgAdapter.make(), USER_SOURCES, PERSON, "from-github-app")).toBe("not_on_search_list");
    expect(await searchState(pgAdapter.make(), USER_SOURCES, PERSON, "listed-but-suspended")).toBe("inactive");
    expect(await searchState(pgAdapter.make(), USER_SOURCES, PERSON, "listed")).toBe("searchable");
    expect(await searchState(pgAdapter.make(), USER_SOURCES, PERSON, "missing")).toBe("unknown");
  });

  it("an explicit connect lists the repository: a legacy name row gets the id and becomes listed, idempotently", async () => {
    await seedSource("legacy-by-name", { repositoryId: 21 }); // connect_source has just verified the id
    await migrate();
    await query(`UPDATE ${LIST} SET github_repository_id = NULL`); // the list row predates the id
    const sql = pgAdapter.make();
    await sql.transaction(listSourceStatements(sql, LIST, PERSON, "legacy-by-name", "21"));
    await sql.transaction(listSourceStatements(sql, LIST, PERSON, "legacy-by-name", "21"));

    const rows = (await query(`SELECT state, github_repository_id, listed_at FROM ${LIST}`)).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0].state).toBe("listed");
    expect(Number(rows[0].github_repository_id)).toBe(21);
    expect(rows[0].listed_at).not.toBeNull();
    expect(await visible()).toEqual(["legacy-by-name"]);
  });

  it("an explicit connect leaves one row when both an id-bound and an id-less legacy row exist", async () => {
    await seedSource("both-rows", { repositoryId: 22 });
    await migrate(); // id-bound legacy row
    await list("both-rows", "legacy_pending", null); // and an id-less one of the same name
    const sql = pgAdapter.make();

    await sql.transaction(listSourceStatements(sql, LIST, PERSON, "both-rows", "22"));

    const rows = (await query(`SELECT state, github_repository_id FROM ${LIST}`)).rows;
    expect(rows.map((r: any) => [r.state, Number(r.github_repository_id)])).toEqual([["listed", 22]]);
    // with the id-bound row gone, a source recreated without an id matches nothing by name
    await query(`DELETE FROM ${LIST}`);
    await query(`UPDATE ${USER_SOURCES} SET github_repository_id = NULL`);
    expect(await visible()).toEqual([]);
  });

  it("a push to an unlisted team source names the missing listing, not lost GitHub access", async () => {
    await migrate();
    await seedSource("acme/notes", { repositoryId: 23 });

    const result = await startIncrementalReindexJob(ENV, PERSON, "acme/notes", [{ path: "a.md", action: "modified" }]);

    expect(result).toMatchObject({ status: "skipped", reason: "not_on_search_list" });
  });

  it("a full rebuild of a source the GitHub service created is skipped: no job, no state change", async () => {
    await migrate();
    await seedSource("from-github-app", { repositoryId: 30, indexState: "failed" });

    const result = await startReindexJob(ENV, PERSON, "from-github-app");

    expect(result.status).toBe("skipped");
    expect(result.message).toContain("not_on_search_list");
    expect(await count("knowledge.reindex_jobs", "from-github-app")).toBe(0);
    const row = (await query(`SELECT index_state, index_generation FROM ${USER_SOURCES} WHERE source = 'from-github-app'`)).rows[0];
    expect([row.index_state, row.index_generation]).toEqual(["failed", 1]);
  });

  it("a pre-created job of a source whose legacy listing expired is cancelled before any GitHub call", async () => {
    await migrate();
    await seedSource("legacy-expired", { repositoryId: 31, indexState: "reindexing" });
    await list("legacy-expired", "legacy_pending", 31, "2000-01-01T00:00:00Z");
    const job = (await query(
      `INSERT INTO knowledge.reindex_jobs (user_id, source, status, generation) VALUES ($1, 'legacy-expired', 'pending', 1) RETURNING id`,
      [PERSON],
    )).rows[0].id;
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const result = await startReindexJob(ENV, PERSON, "legacy-expired", { jobId: job });

    expect(result.status).toBe("skipped");
    expect(fetchSpy).not.toHaveBeenCalled();
    const status = (await query(`SELECT status, errors FROM knowledge.reindex_jobs WHERE id = $1`, [job])).rows[0];
    expect(status.status).toBe("cancelled");
    expect(status.errors).toEqual(["not_on_search_list"]);
    fetchSpy.mockRestore();
  });

  it("list_sources names a connected but unlisted source with its state and nothing else", async () => {
    await migrate();
    await seedSource("from-github-app", { repositoryId: 33 });
    await seedSource("template-fork", { repositoryId: 35, sourceType: "platform" }); // never on the person's list
    await seedSource("listed", { repositoryId: 34 });
    await list("listed", "listed", 34);
    const ctx = await resolveUserContext(ENV, PERSON);

    const sources = await personalListSources(ENV, ctx);

    expect(sources).toEqual([{ source: "from-github-app", source_type: "ds", doc_count: 0, search_state: "not_on_search_list" }]);
  });

  it("the legacy platform indexer refuses a personal (L4) source even when it is listed", async () => {
    await migrate();
    const source = "DS-autonomous-agents"; // an L4 source of the platform registry
    await seedSource(source, { repositoryId: 40 });
    await list(source, "listed", 40);
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    expect(await reindexFiles(ENV, { source, files: [{ path: "a.md", action: "modified" }] } as any))
      .toMatchObject({ status: "skipped", reason: "personal_source_indexed_by_personal_pipeline", processed: 0 });
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("a push to a source the GitHub service created is skipped with the reason, no job", async () => {
    await migrate();
    await seedSource("from-github-app", { repositoryId: 32 });

    const result = await startIncrementalReindexJob(ENV, PERSON, "from-github-app", [{ path: "notes/a.md", action: "modified" }]);

    expect(result).toMatchObject({ status: "skipped", reason: "not_on_search_list" });
    expect(await count("knowledge.reindex_jobs", "from-github-app")).toBe(0);
  });

  it("a named team repository opens without a manual connect, but not once the person disconnected or purged it", async () => {
    await migrate();
    await query(`CREATE TABLE knowledge.github_user_repo_bindings (
      user_id TEXT, repository_id BIGINT, installation_id BIGINT, github_owner TEXT, github_repo TEXT,
      generation BIGINT DEFAULT 1, active BOOLEAN DEFAULT true)`);
    await query(`CREATE TABLE knowledge.github_team_reindex_subscriptions (user_id TEXT, source TEXT, active BOOLEAN)`);
    await query(`INSERT INTO knowledge.github_user_repo_bindings (user_id, repository_id, installation_id, github_owner, github_repo)
      VALUES ($1, 41, 9, 'acme', 'Fresh'), ($1, 42, 9, 'acme', 'Used'), ($1, 43, 9, 'acme', 'Old')`, [PERSON]);
    const env = { ...ENV, GITHUB_TEAM_REPOS_ENABLED: "true" };
    const open = async (source: string) => (await withNamedTeamSource(
      env, { userId: PERSON, sources: [], sourceNames: [] }, source, "read"))?.source ?? null;

    expect(await open("acme/fresh")).toBe("acme/Fresh");
    expect(await count(USER_SOURCES, "acme/Fresh")).toBe(0);

    await seedSource("acme/Used", { repositoryId: 42 });
    await list("acme/Used", "listed", 42);
    await disconnectSource(env, PERSON, "acme/Used");
    expect(await open("acme/used")).toBeNull();
    await purgeSource(env, PERSON, "acme/Used");
    expect(await count(USER_SOURCES, "acme/Used")).toBe(0);
    expect(await open("acme/used")).toBeNull();

    // Disconnected before the search list existed: no list row until the purge leaves one.
    await seedSource("acme/Old", { active: false, repositoryId: 43, indexState: "failed" });
    await purgeSource(env, PERSON, "acme/Old");
    expect(await count(USER_SOURCES, "acme/Old")).toBe(0);
    expect(await open("acme/old")).toBeNull();
    expect(await visible()).toEqual([]);

    // Disconnected under a short name the GitHub App stored without a repository id.
    await query(`INSERT INTO knowledge.github_user_repo_bindings (user_id, repository_id, installation_id, github_owner, github_repo)
      VALUES ($1, 44, 9, 'acme', 'Short')`, [PERSON]);
    await seedSource("Short", { active: false });
    await query(`UPDATE ${USER_SOURCES} SET github_owner = 'Acme', github_repo = 'Short' WHERE user_id = $1 AND source = 'Short'`, [PERSON]);
    expect(await open("acme/short")).toBeNull();

    // Disconnected with the index marked, and paused by a GitHub App suspension during a rebuild.
    for (const indexState of ["failed", "reindexing", "ready"]) {
      await query(`UPDATE ${USER_SOURCES} SET index_state = $2 WHERE user_id = $1 AND source = 'Short'`, [PERSON, indexState]);
      expect(await open("acme/short")).toBeNull();
    }

    // A forked platform template: stored inactive from the start, never disconnected.
    await query(`UPDATE ${USER_SOURCES} SET source_type = 'platform' WHERE user_id = $1 AND source = 'Short'`, [PERSON]);
    expect(await open("acme/short")).toBe("acme/Short");
    await disconnectSource(env, PERSON, "Short");
    expect(await open("acme/short")).toBeNull();

    // The same row active and never listed: stored by the GitHub App, not connected by the person.
    await query(`UPDATE ${USER_SOURCES} SET active = true WHERE user_id = $1 AND source = 'Short'`, [PERSON]);
    expect(await open("acme/short")).toBe("acme/Short");
    expect(await count(USER_SOURCES, "acme/Short")).toBe(0);

    // Connected by the person, index still building: readable live, and a write adds no second connection.
    await list("Short", "listed", 44);
    expect(await open("acme/short")).toBe("acme/Short");
    expect(await withNamedTeamSource(env, { userId: PERSON, sources: [], sourceNames: [] }, "acme/short", "write")).toBeNull();
    expect(await count(USER_SOURCES, "acme/Short")).toBe(0);

    // Purged afterwards: only the search list row is left, and it still blocks.
    await query(`DELETE FROM ${USER_SOURCES} WHERE user_id = $1 AND source = 'Short'`, [PERSON]);
    expect(await open("acme/short")).toBeNull();
  });
});
