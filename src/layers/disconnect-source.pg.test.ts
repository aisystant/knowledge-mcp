/**
 * disconnectSource for a personal source against a REAL PostgreSQL (WP-589 F31, DP.ARCH.015 §3.4).
 *
 * Since #163 a disconnect deletes the source's index in one transaction: the row is marked inactive
 * and 'failed' with a new generation, the chunks (with their vectors) and file statuses are deleted,
 * live reindex jobs are cancelled. The unit tests in personal.test.ts feed canned rows, so they cannot
 * see whether the DELETEs really empty the tables, whether the transaction really rolls back on a late
 * failure, or what two concurrent disconnects of one source do under FOR UPDATE. This suite runs the
 * real function with @neondatabase/serverless replaced by the same thin adapter over `pg` as
 * purge-source.pg.test.ts.
 *
 * Out of scope here: the team branch (source with "/", its own transaction with subscriptions) and a
 * reconnect through connectSource (it checks the repository against GitHub).
 *
 * Skipped unless DISCONNECT_PG_URL is set. It must point at a LOOPBACK database created for the
 * purpose: the suite DROPs and recreates schema `knowledge` there, and refuses any other host.
 * Give it its own database: team-disconnect-source.pg.test.ts recreates the same schema, and the two
 * suites break each other when run in parallel against one database.
 *
 *   initdb -D <dir> -U postgres --auth=trust
 *   pg_ctl -D <dir> -o "-p 55452 -c listen_addresses=127.0.0.1" start
 *   createdb -h 127.0.0.1 -p 55452 -U postgres disconnecttest
 *   npm i --no-save pg
 *   DISCONNECT_PG_URL=postgres://postgres@127.0.0.1:55452/disconnecttest npx vitest run src/layers/disconnect-source.pg.test.ts
 *
 * The schema fixture is src/test-support/disconnect-source-schema.sql (see its header for provenance).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { disconnectSource } from "./personal.js";

const PG_URL = process.env.DISCONNECT_PG_URL;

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
const SOURCE = "DS-personal";
const SIBLING = "DS-other";
const REPOSITORY_ID = "424242";
const ENV = { DATABASE_URL: PG_URL ?? "" };

type JobStatus = "pending" | "running" | "succeeded" | "failed" | "cancelled";

async function seedSource(userId: string, source: string, opts: { docs: number; jobs: JobStatus[] }) {
  const pool = pgAdapter.holder.pool;
  await pool.query(
    `INSERT INTO knowledge.user_sources (user_id, source, github_owner, github_repo, active, github_repository_id, index_generation)
     VALUES ($1, $2, 'test-owner', $2, true, $3, 5)`,
    [userId, source, REPOSITORY_ID],
  );
  for (let i = 0; i < opts.docs; i++) await seedDocument(userId, source, `file-${i}.md`);
  for (const status of opts.jobs) {
    await pool.query(
      `INSERT INTO knowledge.reindex_jobs (user_id, source, status, processed, total) VALUES ($1, $2, $3, 7, 9)`,
      [userId, source, status],
    );
  }
}

async function seedDocument(userId: string, source: string, filename: string) {
  const pool = pgAdapter.holder.pool;
  await pool.query(
    `INSERT INTO knowledge.documents (user_id, filename, content, source, embedding) VALUES ($1, $3, 'text', $2, '[0.1,0.2,0.3]')`,
    [userId, source, filename],
  );
  await pool.query(
    `INSERT INTO knowledge.file_index_status (user_id, source, filename, status) VALUES ($1, $2, $3, 'indexed')`,
    [userId, source, filename],
  );
}

async function indexRows(userId: string, source: string) {
  const pool = pgAdapter.holder.pool;
  const one = async (table: string) =>
    Number((await pool.query(`SELECT COUNT(*)::int AS n FROM knowledge.${table} WHERE user_id = $1 AND source = $2`, [userId, source])).rows[0].n);
  return { documents: await one("documents"), file_index_status: await one("file_index_status") };
}

async function sourceRow(userId: string, source: string) {
  const rows = (await pgAdapter.holder.pool.query(
    `SELECT active, index_state, index_generation, github_repository_id::text AS github_repository_id
       FROM knowledge.user_sources WHERE user_id = $1 AND source = $2`, [userId, source])).rows;
  return rows[0];
}

/** Whole rows of finished jobs, compared before and after a disconnect. */
async function finishedJobs(userId: string, source: string) {
  return (await pgAdapter.holder.pool.query(
    `SELECT * FROM knowledge.reindex_jobs WHERE user_id = $1 AND source = $2 AND status IN ('succeeded', 'failed')
      ORDER BY status`, [userId, source])).rows;
}

async function jobs(userId: string, source: string) {
  return (await pgAdapter.holder.pool.query(
    `SELECT status, processed, total, finished_at FROM knowledge.reindex_jobs
      WHERE user_id = $1 AND source = $2 ORDER BY status`, [userId, source])).rows;
}

describe.skipIf(!PG_URL)("disconnectSource of a personal source on real PostgreSQL (WP-589 F31)", () => {
  beforeAll(async () => {
    const url = new URL(PG_URL ?? "");
    if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(url.hostname)) throw new Error("test databases must be loopback");
    // Optional dependency, installed with --no-save only for this probe.
    const pg = await import("pg" as string);
    // One connection holds the row lock in the concurrency case, two more run the disconnects.
    pgAdapter.holder.pool = new pg.default.Pool({ connectionString: PG_URL, max: 4 });
    await pgAdapter.holder.pool.query(readFileSync(resolve(__dirname, "../test-support/disconnect-source-schema.sql"), "utf8"));
  });

  afterAll(async () => {
    await pgAdapter.holder.pool?.end();
  });

  beforeEach(async () => {
    pgAdapter.holder.afterTransaction = null;
    await pgAdapter.holder.pool.query("DROP TRIGGER IF EXISTS fail_after_cancel ON knowledge.reindex_jobs");
    await pgAdapter.holder.pool.query(
      "TRUNCATE knowledge.documents, knowledge.file_index_status, knowledge.reindex_jobs, knowledge.user_sources RESTART IDENTITY CASCADE",
    );
    // The source under test, the same person's other source, and another person's source of the same name.
    await seedSource(PERSON, SOURCE, { docs: 3, jobs: ["pending", "running", "succeeded", "failed"] });
    await seedSource(PERSON, SIBLING, { docs: 2, jobs: ["running"] });
    await seedSource(OTHER, SOURCE, { docs: 4, jobs: ["pending"] });
  });

  it("deletes the chunks and file statuses, fences the index and keeps the verified repository binding", async () => {
    const result = await disconnectSource(ENV, PERSON, SOURCE);
    expect(result).toEqual({ source: SOURCE, status: "disconnected", documents_kept: 0, documents_deleted: 3 });
    expect(await indexRows(PERSON, SOURCE)).toEqual({ documents: 0, file_index_status: 0 });
    expect(await sourceRow(PERSON, SOURCE)).toEqual({
      active: false, index_state: "failed", index_generation: 6, github_repository_id: REPOSITORY_ID,
    });
  });

  it("cancels only live jobs and leaves finished ones exactly as they were", async () => {
    // Finished jobs get distinctive values, so a disconnect that rewrote them would show.
    await pgAdapter.holder.pool.query(
      `UPDATE knowledge.reindex_jobs SET processed = 11, total = 12, finished_at = '2026-12-20T10:00:00Z',
              errors = '[{"file":"a.md"}]'::jsonb
        WHERE user_id = $1 AND source = $2 AND status = 'failed'`, [PERSON, SOURCE]);
    await pgAdapter.holder.pool.query(
      `UPDATE knowledge.reindex_jobs SET processed = 21, total = 21, finished_at = '2026-12-21T10:00:00Z'
        WHERE user_id = $1 AND source = $2 AND status = 'succeeded'`, [PERSON, SOURCE]);
    const finishedBefore = await finishedJobs(PERSON, SOURCE);
    await disconnectSource(ENV, PERSON, SOURCE);
    expect(await finishedJobs(PERSON, SOURCE)).toEqual(finishedBefore);
    expect(finishedBefore).toHaveLength(2);
    expect(await jobs(PERSON, SOURCE)).toEqual(expect.arrayContaining([
      { status: "cancelled", processed: 7, total: 9, finished_at: null },
    ]));
    expect((await jobs(PERSON, SOURCE)).map((j: { status: string }) => j.status)).toEqual(["cancelled", "cancelled", "failed", "succeeded"]);
  });

  it("leaves the same person's other source and another person's source of the same name untouched", async () => {
    await disconnectSource(ENV, PERSON, SOURCE);
    expect(await indexRows(PERSON, SIBLING)).toEqual({ documents: 2, file_index_status: 2 });
    expect(await sourceRow(PERSON, SIBLING)).toMatchObject({ active: true, index_state: "ready", index_generation: 5 });
    expect((await jobs(PERSON, SIBLING)).map((j: { status: string }) => j.status)).toEqual(["running"]);
    expect(await indexRows(OTHER, SOURCE)).toEqual({ documents: 4, file_index_status: 4 });
    expect(await sourceRow(OTHER, SOURCE)).toMatchObject({ active: true, index_state: "ready", index_generation: 5 });
    expect((await jobs(OTHER, SOURCE)).map((j: { status: string }) => j.status)).toEqual(["pending"]);
  });

  it("a repeat disconnect cleans what a late writer left and raises the fence again", async () => {
    await disconnectSource(ENV, PERSON, SOURCE);
    // A job from the old generation that was already past its fence check writes one more chunk.
    await seedDocument(PERSON, SOURCE, "late.md");
    const again = await disconnectSource(ENV, PERSON, SOURCE);
    expect(again).toEqual({ source: SOURCE, status: "already_disconnected", documents_kept: 0, documents_deleted: 1 });
    expect(await indexRows(PERSON, SOURCE)).toEqual({ documents: 0, file_index_status: 0 });
    // Every disconnect fences: a job still holding generation 6 must not write after this call either.
    expect(await sourceRow(PERSON, SOURCE)).toMatchObject({ active: false, index_state: "failed", index_generation: 7 });
  });

  it("rolls everything back when the last statement of the transaction fails", async () => {
    // Fires after the last statement (the job cancel) has run, so every earlier change - the row,
    // the chunks, the file statuses and the cancelled jobs - is already made and must be undone.
    await pgAdapter.holder.pool.query(`
      CREATE OR REPLACE FUNCTION knowledge.fail_after_cancel() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'injected failure'; END $$`);
    await pgAdapter.holder.pool.query(`
      CREATE TRIGGER fail_after_cancel AFTER UPDATE ON knowledge.reindex_jobs
      FOR EACH STATEMENT EXECUTE FUNCTION knowledge.fail_after_cancel()`);
    await expect(disconnectSource(ENV, PERSON, SOURCE)).rejects.toThrow("injected failure");
    expect(await indexRows(PERSON, SOURCE)).toEqual({ documents: 3, file_index_status: 3 });
    expect(await sourceRow(PERSON, SOURCE)).toEqual({
      active: true, index_state: "ready", index_generation: 5, github_repository_id: REPOSITORY_ID,
    });
    expect((await jobs(PERSON, SOURCE)).map((j: { status: string }) => j.status)).toEqual(["failed", "pending", "running", "succeeded"]);
  });

  it("two concurrent disconnects of one source delete each chunk once and answer disconnected only once", async () => {
    const holder = await pgAdapter.holder.pool.connect();
    let calls: Promise<Awaited<ReturnType<typeof disconnectSource>>>[] = [];
    try {
      // Hold the row lock so both calls are queued on FOR UPDATE at the same time.
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM knowledge.user_sources WHERE user_id = $1 AND source = $2 FOR UPDATE", [PERSON, SOURCE]);
      calls = [disconnectSource(ENV, PERSON, SOURCE), disconnectSource(ENV, PERSON, SOURCE)];
      await waitForLockWaiters(2);
      await holder.query("COMMIT");
      const results = await Promise.all(calls);
      expect(results.map((r) => r.status).sort()).toEqual(["already_disconnected", "disconnected"]);
      // Exactly one call deletes the chunks and the other finds nothing: no split or compensating counts.
      expect(results.map((r) => r.documents_deleted).sort((a, b) => a - b)).toEqual([0, 3]);
      expect(results.map((r) => r.documents_kept)).toEqual([0, 0]);
    } finally {
      // If the case failed before COMMIT, do not hand the pool a connection still holding the row lock.
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
      // and wait for each call (allSettled, not all: all stops at the first rejection), so neither runs
      // into the next case.
      await Promise.allSettled(calls);
    }
    expect(await indexRows(PERSON, SOURCE)).toEqual({ documents: 0, file_index_status: 0 });
    expect(await sourceRow(PERSON, SOURCE)).toMatchObject({ active: false, index_state: "failed", index_generation: 7 });
  });

  it("with no source row it deletes chunks left under the name and answers a clean-up, not an error", async () => {
    // What a partial purge leaves: the row is gone, chunks under the name are not.
    await pgAdapter.holder.pool.query("DELETE FROM knowledge.user_sources WHERE user_id = $1 AND source = $2", [PERSON, SOURCE]);
    const result = await disconnectSource(ENV, PERSON, SOURCE);
    // Like the team branch: the clean-up succeeded, so no `error` (which the tool maps to not_found).
    expect(result).toEqual({ source: SOURCE, status: "already_disconnected", documents_kept: 0, documents_deleted: 3 });
    // A second call finds nothing left: now it is "not connected".
    const again = await disconnectSource(ENV, PERSON, SOURCE);
    expect(again).toMatchObject({ status: "already_disconnected", documents_deleted: 0 });
    expect(again.error).toContain("не подключён");
  });

  it("with no source row and no chunks, leftover file statuses or live jobs still count as a clean-up", async () => {
    await pgAdapter.holder.pool.query("DELETE FROM knowledge.user_sources WHERE user_id = $1 AND source = $2", [PERSON, SOURCE]);
    await pgAdapter.holder.pool.query("DELETE FROM knowledge.documents WHERE user_id = $1 AND source = $2", [PERSON, SOURCE]);
    // File statuses (3) and live jobs (2) are left under the name.
    const result = await disconnectSource(ENV, PERSON, SOURCE);
    expect(result).toEqual({ source: SOURCE, status: "already_disconnected", documents_kept: 0, documents_deleted: 0 });
    expect(await indexRows(PERSON, SOURCE)).toEqual({ documents: 0, file_index_status: 0 });
    expect((await jobs(PERSON, SOURCE)).map((j: { status: string }) => j.status)).toEqual(["cancelled", "cancelled", "failed", "succeeded"]);
    expect(await indexRows(PERSON, SOURCE)).toEqual({ documents: 0, file_index_status: 0 });
    expect(await indexRows(OTHER, SOURCE)).toEqual({ documents: 4, file_index_status: 4 });
  });
});

/** Waits until `count` sessions are blocked on a lock, so the concurrency case really overlaps. */
async function waitForLockWaiters(count: number) {
  // 3 s, well inside the 5 s test timeout: on failure the case must still reach its cleanup.
  for (let i = 0; i < 60; i++) {
    const rows = (await pgAdapter.holder.pool.query(
      `SELECT COUNT(*)::int AS n FROM pg_stat_activity
        WHERE wait_event_type = 'Lock' AND datname = current_database() AND query LIKE '%FOR UPDATE%'`)).rows;
    if (rows[0].n >= count) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`expected ${count} sessions waiting on the row lock`);
}
