/**
 * disconnectSource for a TEAM source (an organization repository, "owner/repo") against a REAL
 * PostgreSQL (WP-589 F31, follow-up to disconnect-source.pg.test.ts).
 *
 * With GITHUB_TEAM_REPOS_ENABLED a source whose name has "/" takes its own transaction: the row is
 * locked, the chunks are counted first (that count is documents_deleted), the row is marked inactive
 * and 'failed' with a new generation (with or without a GitHub binding), chunks and file statuses
 * are deleted, live jobs cancelled and the push subscription switched off. This suite runs the real
 * function with @neondatabase/serverless replaced by the same thin adapter over `pg`.
 *
 * Out of scope: the flag switched off (a "/" name then takes the personal branch) and reconnect.
 *
 * Skipped unless TEAM_DISCONNECT_PG_URL is set. It must point at a LOOPBACK database created for the
 * purpose: the suite DROPs and recreates schema `knowledge` there, and refuses any other host.
 * Give it its own database: disconnect-source.pg.test.ts recreates the same schema, and the two
 * suites break each other when run in parallel against one database.
 *
 *   initdb -D <dir> -U postgres --auth=trust
 *   pg_ctl -D <dir> -o "-p 55453 -c listen_addresses=127.0.0.1" start
 *   createdb -h 127.0.0.1 -p 55453 -U postgres teamdisconnecttest
 *   npm i --no-save pg
 *   TEAM_DISCONNECT_PG_URL=postgres://postgres@127.0.0.1:55453/teamdisconnecttest npx vitest run src/layers/team-disconnect-source.pg.test.ts
 *
 * The schema fixture is src/test-support/disconnect-source-schema.sql, shared with the personal suite.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { disconnectSource } from "./personal.js";

const PG_URL = process.env.TEAM_DISCONNECT_PG_URL;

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
const SOURCE = "acme-org/handbook";
const SIBLING = "acme-org/playbook";
const REPOSITORY_ID = "7001";
const SIBLING_REPOSITORY_ID = "7002";
const INSTALLATION_ID = "900";
// The flag travels with every call; nothing global to restore between tests.
const ENV = { DATABASE_URL: PG_URL ?? "", GITHUB_TEAM_REPOS_ENABLED: "true" };

type JobStatus = "pending" | "running" | "succeeded" | "failed";

async function seedTeamSource(userId: string, source: string, repositoryId: string, opts: { docs: number; jobs: JobStatus[] }) {
  const pool = pgAdapter.holder.pool;
  const [owner, repo] = source.split("/");
  await pool.query(
    `INSERT INTO knowledge.user_sources
       (user_id, source, github_owner, github_repo, active, github_repository_id, github_user_binding_id, index_generation)
     VALUES ($1, $2, $3, $4, true, $5, $5, 5)`,
    [userId, source, owner, repo, repositoryId],
  );
  await pool.query(
    `INSERT INTO knowledge.github_team_reindex_subscriptions (user_id, repository_id, installation_id, source, active)
     VALUES ($1, $2, $3, $4, true)`,
    [userId, repositoryId, INSTALLATION_ID, source],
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
  return (await pgAdapter.holder.pool.query(
    `SELECT active, index_state, index_generation,
            github_repository_id::text AS github_repository_id, github_user_binding_id::text AS github_user_binding_id
       FROM knowledge.user_sources WHERE user_id = $1 AND source = $2`, [userId, source])).rows[0];
}

async function subscriptionActive(userId: string, repositoryId: string) {
  return (await pgAdapter.holder.pool.query(
    `SELECT active FROM knowledge.github_team_reindex_subscriptions WHERE user_id = $1 AND repository_id = $2`,
    [userId, repositoryId])).rows[0]?.active;
}

async function jobStatuses(userId: string, source: string) {
  return (await pgAdapter.holder.pool.query(
    `SELECT status FROM knowledge.reindex_jobs WHERE user_id = $1 AND source = $2 ORDER BY status`, [userId, source]))
    .rows.map((r: { status: string }) => r.status);
}

/** Whole rows of finished jobs, compared before and after a disconnect. */
async function finishedJobs(userId: string, source: string) {
  return (await pgAdapter.holder.pool.query(
    `SELECT * FROM knowledge.reindex_jobs WHERE user_id = $1 AND source = $2 AND status IN ('succeeded', 'failed')
      ORDER BY status`, [userId, source])).rows;
}

describe.skipIf(!PG_URL)("disconnectSource of a team source on real PostgreSQL (WP-589 F31)", () => {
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
    await pgAdapter.holder.pool.query("DROP TRIGGER IF EXISTS fail_after_subscription ON knowledge.github_team_reindex_subscriptions");
    await pgAdapter.holder.pool.query(
      `TRUNCATE knowledge.documents, knowledge.file_index_status, knowledge.reindex_jobs, knowledge.user_sources,
                knowledge.github_team_reindex_subscriptions RESTART IDENTITY CASCADE`,
    );
    // The source under test, the same person's other team source, and another person subscribed to
    // the SAME repository under the same name.
    await seedTeamSource(PERSON, SOURCE, REPOSITORY_ID, { docs: 3, jobs: ["pending", "running", "succeeded", "failed"] });
    await seedTeamSource(PERSON, SIBLING, SIBLING_REPOSITORY_ID, { docs: 2, jobs: ["running"] });
    await seedTeamSource(OTHER, SOURCE, REPOSITORY_ID, { docs: 4, jobs: ["pending"] });
    // Finished jobs get distinctive values, so a disconnect that rewrote them would show.
    await pgAdapter.holder.pool.query(
      `UPDATE knowledge.reindex_jobs SET processed = 11, total = 12, finished_at = '2026-12-20T10:00:00Z',
              errors = '[{"file":"a.md"}]'::jsonb
        WHERE user_id = $1 AND source = $2 AND status = 'failed'`, [PERSON, SOURCE]);
    await pgAdapter.holder.pool.query(
      `UPDATE knowledge.reindex_jobs SET processed = 21, total = 21, finished_at = '2026-12-21T10:00:00Z'
        WHERE user_id = $1 AND source = $2 AND status = 'succeeded'`, [PERSON, SOURCE]);
  });

  it("deletes the index, fences the row, cancels live jobs and switches off the push subscription, touching nobody else", async () => {
    const finishedBefore = await finishedJobs(PERSON, SOURCE);
    const result = await disconnectSource(ENV, PERSON, SOURCE);
    expect(result).toEqual({ source: SOURCE, status: "disconnected", documents_kept: 0, documents_deleted: 3 });
    expect(await indexRows(PERSON, SOURCE)).toEqual({ documents: 0, file_index_status: 0 });
    expect(await sourceRow(PERSON, SOURCE)).toEqual({
      active: false, index_state: "failed", index_generation: 6,
      github_repository_id: REPOSITORY_ID, github_user_binding_id: REPOSITORY_ID,
    });
    expect(await jobStatuses(PERSON, SOURCE)).toEqual(["cancelled", "cancelled", "failed", "succeeded"]);
    expect(await finishedJobs(PERSON, SOURCE)).toEqual(finishedBefore);
    expect(finishedBefore).toHaveLength(2);
    expect(await subscriptionActive(PERSON, REPOSITORY_ID)).toBe(false);
    // The same person's other team source and another person on the same repository are untouched.
    expect(await indexRows(PERSON, SIBLING)).toEqual({ documents: 2, file_index_status: 2 });
    expect(await sourceRow(PERSON, SIBLING)).toMatchObject({ active: true, index_state: "ready", index_generation: 5 });
    expect(await jobStatuses(PERSON, SIBLING)).toEqual(["running"]);
    expect(await subscriptionActive(PERSON, SIBLING_REPOSITORY_ID)).toBe(true);
    expect(await indexRows(OTHER, SOURCE)).toEqual({ documents: 4, file_index_status: 4 });
    expect(await sourceRow(OTHER, SOURCE)).toMatchObject({ active: true, index_state: "ready", index_generation: 5 });
    expect(await jobStatuses(OTHER, SOURCE)).toEqual(["pending"]);
    expect(await subscriptionActive(OTHER, REPOSITORY_ID)).toBe(true);
  });

  it("a repeat disconnect counts only a late writer's chunk, keeps the binding, keeps the subscription off and fences again", async () => {
    await disconnectSource(ENV, PERSON, SOURCE);
    await seedDocument(PERSON, SOURCE, "late.md");
    const again = await disconnectSource(ENV, PERSON, SOURCE);
    expect(again).toEqual({ source: SOURCE, status: "already_disconnected", documents_kept: 0, documents_deleted: 1 });
    expect(await indexRows(PERSON, SOURCE)).toEqual({ documents: 0, file_index_status: 0 });
    expect(await sourceRow(PERSON, SOURCE)).toEqual({
      active: false, index_state: "failed", index_generation: 7,
      github_repository_id: REPOSITORY_ID, github_user_binding_id: REPOSITORY_ID,
    });
    expect(await subscriptionActive(PERSON, REPOSITORY_ID)).toBe(false);
  });

  it("rolls everything back when the last statement (the subscription switch-off) fails", async () => {
    await pgAdapter.holder.pool.query(`
      CREATE OR REPLACE FUNCTION knowledge.fail_after_subscription() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'injected failure'; END $$`);
    await pgAdapter.holder.pool.query(`
      CREATE TRIGGER fail_after_subscription AFTER UPDATE ON knowledge.github_team_reindex_subscriptions
      FOR EACH STATEMENT EXECUTE FUNCTION knowledge.fail_after_subscription()`);
    await expect(disconnectSource(ENV, PERSON, SOURCE)).rejects.toThrow("injected failure");
    expect(await indexRows(PERSON, SOURCE)).toEqual({ documents: 3, file_index_status: 3 });
    expect(await sourceRow(PERSON, SOURCE)).toEqual({
      active: true, index_state: "ready", index_generation: 5,
      github_repository_id: REPOSITORY_ID, github_user_binding_id: REPOSITORY_ID,
    });
    expect(await jobStatuses(PERSON, SOURCE)).toEqual(["failed", "pending", "running", "succeeded"]);
    expect(await subscriptionActive(PERSON, REPOSITORY_ID)).toBe(true);
  });

  it("two concurrent disconnects of one team source: one deletes and reports the chunks, the other finds nothing", async () => {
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
      const byStatus = Object.fromEntries(results.map((r) => [r.status, r.documents_deleted]));
      expect(byStatus).toEqual({ disconnected: 3, already_disconnected: 0 });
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
    // Each call raises the fence: the UPDATE does not depend on the row being active.
    expect(await sourceRow(PERSON, SOURCE)).toMatchObject({ active: false, index_state: "failed", index_generation: 7 });
    expect(await subscriptionActive(PERSON, REPOSITORY_ID)).toBe(false);
  });

  it("with no source row it deletes the chunks left under the name and answers already_disconnected without an error", async () => {
    await pgAdapter.holder.pool.query("DELETE FROM knowledge.user_sources WHERE user_id = $1 AND source = $2", [PERSON, SOURCE]);
    const result = await disconnectSource(ENV, PERSON, SOURCE);
    // Unlike the personal branch, the team branch adds no `error` here.
    expect(result).toEqual({ source: SOURCE, status: "already_disconnected", documents_kept: 0, documents_deleted: 3 });
    expect(await indexRows(PERSON, SOURCE)).toEqual({ documents: 0, file_index_status: 0 });
    expect(await subscriptionActive(PERSON, REPOSITORY_ID)).toBe(false);
    expect(await indexRows(OTHER, SOURCE)).toEqual({ documents: 4, file_index_status: 4 });
    expect(await subscriptionActive(OTHER, REPOSITORY_ID)).toBe(true);
  });

  it("a team row without a GitHub binding is disconnected whole: the row agrees with the answer", async () => {
    // connectSource always binds a team source; such a row comes only from a manual write. Before the
    // fix it lost its index but stayed active and 'ready' while the answer said "disconnected".
    await pgAdapter.holder.pool.query(
      "UPDATE knowledge.user_sources SET github_user_binding_id = NULL WHERE user_id = $1 AND source = $2", [PERSON, SOURCE]);
    const result = await disconnectSource(ENV, PERSON, SOURCE);
    expect(result).toEqual({ source: SOURCE, status: "disconnected", documents_kept: 0, documents_deleted: 3 });
    expect(await indexRows(PERSON, SOURCE)).toEqual({ documents: 0, file_index_status: 0 });
    expect(await sourceRow(PERSON, SOURCE)).toEqual({
      active: false, index_state: "failed", index_generation: 6,
      github_repository_id: REPOSITORY_ID, github_user_binding_id: null,
    });
    expect(await jobStatuses(PERSON, SOURCE)).toEqual(["cancelled", "cancelled", "failed", "succeeded"]);
    expect(await subscriptionActive(PERSON, REPOSITORY_ID)).toBe(false);
    // A second call sees the row inactive and says so; like every disconnect it raises the fence again.
    expect(await disconnectSource(ENV, PERSON, SOURCE)).toEqual(
      { source: SOURCE, status: "already_disconnected", documents_kept: 0, documents_deleted: 0 });
    expect(await sourceRow(PERSON, SOURCE)).toEqual({
      active: false, index_state: "failed", index_generation: 7,
      github_repository_id: REPOSITORY_ID, github_user_binding_id: null,
    });
  });
});

/** Waits until `count` sessions are blocked on the row lock, so the concurrency case really overlaps. */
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
