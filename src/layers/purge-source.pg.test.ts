/**
 * purgeSource and listOwnedSourceNames against a REAL PostgreSQL (WP-554, 2026-12-15).
 *
 * The unit tests in personal.test.ts feed canned rows to the module, so they cannot see whether the
 * DELETEs really empty the four tables, whether the re-count really notices a row that came back,
 * or whether one person's purge leaves another person's source of the same name alone. This suite
 * runs the real functions with @neondatabase/serverless replaced by a thin adapter over `pg`.
 *
 * Skipped unless PURGE_PG_URL is set. It must point at a LOOPBACK database created for the purpose:
 * the suite DROPs and recreates schema `knowledge` there, and refuses any other host.
 *
 *   initdb -D <dir> -U postgres --auth=trust
 *   pg_ctl -D <dir> -o "-p 55451 -c listen_addresses=127.0.0.1" start
 *   createdb -h 127.0.0.1 -p 55451 -U postgres purgetest
 *   npm i --no-save pg
 *   PURGE_PG_URL=postgres://postgres@127.0.0.1:55451/purgetest npx vitest run src/layers/purge-source.pg.test.ts
 *
 * The schema fixture is src/test-support/purge-source-schema.sql (see its header for provenance).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { listOwnedSourceNames, purgeSource } from "./personal.js";

const PG_URL = process.env.PURGE_PG_URL;

// vi.mock is hoisted above the imports, so everything its factory needs lives in vi.hoisted.
const pgAdapter = vi.hoisted(() => {
  const holder: { pool: any; afterTransaction: (() => Promise<void>) | null } = { pool: null, afterTransaction: null };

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

  /** Mimics the parts of the neon() HTTP client these functions use: a lazy tagged template,
   *  sql.unsafe(), and sql.transaction([...]) as one BEGIN/COMMIT on a single connection. */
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
        if (holder.afterTransaction) await holder.afterTransaction();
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
const OTHER = "test-person-b";
const ENV = { DATABASE_URL: PG_URL ?? "" };

async function seedSource(userId: string, source: string, opts: { active: boolean; docs: number; jobs: number }) {
  const pool = pgAdapter.holder.pool;
  await pool.query(
    `INSERT INTO knowledge.user_sources (user_id, source, github_owner, github_repo, active)
     VALUES ($1, $2, 'test-owner', $2, $3)`,
    [userId, source, opts.active],
  );
  for (let i = 0; i < opts.docs; i++) {
    await pool.query(
      `INSERT INTO knowledge.documents (user_id, filename, content, source, embedding)
       VALUES ($1, $3, 'text', $2, '[0.1,0.2,0.3]')`,
      [userId, source, `file-${i}.md`],
    );
    await pool.query(
      `INSERT INTO knowledge.file_index_status (user_id, source, filename, status) VALUES ($1, $2, $3, 'indexed')`,
      [userId, source, `file-${i}.md`],
    );
  }
  for (let i = 0; i < opts.jobs; i++) {
    await pool.query(`INSERT INTO knowledge.reindex_jobs (user_id, source) VALUES ($1, $2)`, [userId, source]);
  }
}

async function countRows(userId: string, source: string): Promise<Record<string, number>> {
  const pool = pgAdapter.holder.pool;
  const one = async (table: string) =>
    Number((await pool.query(`SELECT COUNT(*)::int AS n FROM knowledge.${table} WHERE user_id = $1 AND source = $2`, [userId, source])).rows[0].n);
  return {
    documents: await one("documents"),
    file_index_status: await one("file_index_status"),
    reindex_jobs: await one("reindex_jobs"),
    user_sources: await one("user_sources"),
  };
}

describe.skipIf(!PG_URL)("purgeSource on real PostgreSQL (WP-554)", () => {
  beforeAll(async () => {
    const url = new URL(PG_URL ?? "");
    if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(url.hostname)) throw new Error("test databases must be loopback");
    // Optional dependency, installed with --no-save only for this probe.
    const pg = await import("pg" as string);
    pgAdapter.holder.pool = new pg.default.Pool({ connectionString: PG_URL, max: 3 });
    await pgAdapter.holder.pool.query(readFileSync(resolve(__dirname, "../test-support/purge-source-schema.sql"), "utf8"));
  });

  afterAll(async () => {
    await pgAdapter.holder.pool?.end();
  });

  beforeEach(async () => {
    pgAdapter.holder.afterTransaction = null;
    await pgAdapter.holder.pool.query(
      "TRUNCATE knowledge.documents, knowledge.file_index_status, knowledge.reindex_jobs, knowledge.user_sources RESTART IDENTITY CASCADE",
    );
    // The 2026-12-15 situation: one active source kept, others deactivated. A second person owns a
    // source with the SAME name as one of the first person's inactive sources.
    await seedSource(PERSON, "MIM", { active: true, docs: 1, jobs: 1 });
    await seedSource(PERSON, "itikuyig", { active: false, docs: 5, jobs: 3 });
    await seedSource(PERSON, "DS-strategy", { active: false, docs: 2, jobs: 1 });
    await seedSource(OTHER, "itikuyig", { active: true, docs: 4, jobs: 2 });
  });

  it("lists every source the person owns, active or not, and never another person's", async () => {
    expect(await listOwnedSourceNames(ENV, PERSON)).toEqual(["DS-strategy", "MIM", "itikuyig"]);
    expect(await listOwnedSourceNames(ENV, OTHER)).toEqual(["itikuyig"]);
    expect(await listOwnedSourceNames(ENV, "nobody")).toEqual([]);
  });

  it("purges an inactive source completely, including the rows that carry the vectors, and says so only after the re-count", async () => {
    const result = await purgeSource(ENV, PERSON, "itikuyig");
    expect(result).toMatchObject({
      source: "itikuyig", status: "purged", documents_deleted: 5, jobs_deleted: 3,
      verified_tables: ["documents", "file_index_status", "reindex_jobs", "user_sources"],
    });
    expect(result.remaining).toBeUndefined();
    expect(await countRows(PERSON, "itikuyig")).toEqual({ documents: 0, file_index_status: 0, reindex_jobs: 0, user_sources: 0 });
    // no embedding survives anywhere for the purged source
    const left = await pgAdapter.holder.pool.query(
      "SELECT COUNT(*)::int AS n FROM knowledge.documents WHERE user_id = $1 AND source = 'itikuyig' AND embedding IS NOT NULL", [PERSON]);
    expect(left.rows[0].n).toBe(0);
  });

  it("leaves the person's other sources and another person's source of the same name untouched", async () => {
    await purgeSource(ENV, PERSON, "itikuyig");
    expect(await countRows(PERSON, "MIM")).toEqual({ documents: 1, file_index_status: 1, reindex_jobs: 1, user_sources: 1 });
    expect(await countRows(PERSON, "DS-strategy")).toEqual({ documents: 2, file_index_status: 2, reindex_jobs: 1, user_sources: 1 });
    expect(await countRows(OTHER, "itikuyig")).toEqual({ documents: 4, file_index_status: 4, reindex_jobs: 2, user_sources: 1 });
  });

  it("answers not_found for a source the person does not own and deletes nothing", async () => {
    const result = await purgeSource(ENV, PERSON, "someone-elses-repo");
    expect(result.status).toBe("not_found");
    expect(await countRows(OTHER, "itikuyig")).toEqual({ documents: 4, file_index_status: 4, reindex_jobs: 2, user_sources: 1 });
  });

  it("a second purge of the same source is not_found, not a false success", async () => {
    expect((await purgeSource(ENV, PERSON, "DS-strategy")).status).toBe("purged");
    const again = await purgeSource(ENV, PERSON, "DS-strategy");
    expect(again.status).toBe("not_found");
  });

  it("reports partial, never purged, when a row comes back right after the delete", async () => {
    // Simulates an old queue job re-indexing a file between the commit and the re-count.
    pgAdapter.holder.afterTransaction = async () => {
      await pgAdapter.holder.pool.query(
        `INSERT INTO knowledge.documents (user_id, filename, content, source, embedding)
         VALUES ($1, 'late.md', 'text', 'itikuyig', '[0.1]')`, [PERSON]);
    };
    const result = await purgeSource(ENV, PERSON, "itikuyig");
    expect(result.status).toBe("partial");
    expect(result.remaining).toEqual({ documents: 1 });
    expect(result.error).toContain("Удалено не полностью");
    // The retry the message asks for finishes the job: the source row is gone but the stray row still
    // carries the name, so the retry deletes it, re-counts, and only then reports "purged".
    pgAdapter.holder.afterTransaction = null;
    expect(await listOwnedSourceNames(ENV, PERSON)).toContain("itikuyig"); // still authorized to retry
    const retry = await purgeSource(ENV, PERSON, "itikuyig");
    expect(retry).toMatchObject({ status: "purged", documents_deleted: 1 });
    expect(await countRows(PERSON, "itikuyig")).toEqual({ documents: 0, file_index_status: 0, reindex_jobs: 0, user_sources: 0 });
    // nothing is left to retry now
    expect((await purgeSource(ENV, PERSON, "itikuyig")).status).toBe("not_found");
    expect(await listOwnedSourceNames(ENV, PERSON)).not.toContain("itikuyig");
  });

  it("does not let a retry on a name reach another person's rows", async () => {
    // PERSON has no row or data under this name; OTHER does. PERSON's purge must find nothing.
    await seedSource(OTHER, "only-other", { active: true, docs: 2, jobs: 1 });
    expect((await purgeSource(ENV, PERSON, "only-other")).status).toBe("not_found");
    expect(await countRows(OTHER, "only-other")).toEqual({ documents: 2, file_index_status: 2, reindex_jobs: 1, user_sources: 1 });
  });
});
