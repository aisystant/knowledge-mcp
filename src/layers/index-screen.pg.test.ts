/**
 * Screen findings in file_index_status and the owner's summary in the reindex status, against a REAL
 * PostgreSQL (WP-589 F31 slice 2, part 2; migration 042). Unit tests feed canned rows, so they cannot
 * see whether the text[] column is written and read back, or whether the summary queries count right.
 *
 * Skipped unless SCREEN_PG_URL points at a LOOPBACK database created for the purpose (the suite
 * recreates schema `knowledge` from src/test-support/disconnect-source-schema.sql and applies
 * migrations/042-file-index-screen-findings.sql).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildIndexStatusKeptOutQuery, buildIndexStatusSuccessQuery, personalDb } from "./personal.js";
import { getReindexJobStatus } from "./reindex.js";

const PG_URL = process.env.SCREEN_PG_URL;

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

const ENV = { DATABASE_URL: PG_URL ?? "" };
const PERSON = "test-person-a";
const OTHER = "test-person-b";
const SOURCE = "DS-personal";
const STATUS = "knowledge.file_index_status";
const JOB = "11111111-1111-1111-1111-111111111111";

describe.skipIf(!PG_URL)("screen findings and the owner's summary on real PostgreSQL (WP-589 F31)", () => {
  beforeAll(async () => {
    const url = new URL(PG_URL ?? "");
    if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(url.hostname)) throw new Error("test databases must be loopback");
    const pg = await import("pg" as string);
    pgAdapter.holder.pool = new pg.default.Pool({ connectionString: PG_URL, max: 3 });
    await pgAdapter.holder.pool.query(readFileSync(resolve(__dirname, "../test-support/disconnect-source-schema.sql"), "utf8"));
    await pgAdapter.holder.pool.query(readFileSync(resolve(__dirname, "../../migrations/042-file-index-screen-findings.sql"), "utf8"));
    // The shared fixture predates the job kind (migration 009 later columns); the status reads it.
    await pgAdapter.holder.pool.query("ALTER TABLE knowledge.reindex_jobs ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'full'");
  });

  afterAll(async () => { await pgAdapter.holder.pool?.end(); });

  beforeEach(async () => {
    await pgAdapter.holder.pool.query("TRUNCATE knowledge.file_index_status, knowledge.reindex_jobs");
    await pgAdapter.holder.pool.query(
      `INSERT INTO knowledge.reindex_jobs (id, user_id, source, status) VALUES ($1, $2, $3, 'succeeded')`, [JOB, PERSON, SOURCE]);
  });

  const write = (userId: string, filename: string, findings: string[], keptOut = false) => {
    const sql = personalDb(ENV);
    return sql.transaction([keptOut
      ? buildIndexStatusKeptOutQuery(sql, STATUS, SOURCE, userId, filename, "kept out of the index: suspected secret", findings)
      : buildIndexStatusSuccessQuery(sql, STATUS, SOURCE, userId, filename, "0123456789abcdef", findings)]);
  };

  it("stores the kinds, overwrites them on the next run, and the status summarises them for the owner only", async () => {
    await write(PERSON, "notes/deploy.md", ["secret:database-url", "secret:url-credentials"], true);
    await write(PERSON, "notes/contacts.md", ["email", "phone"]);
    await write(PERSON, "notes/log.md", ["high-entropy-string"]);
    await write(PERSON, "notes/clean.md", []);
    await write(PERSON, "notes/broken.md", ["secret:api-key"]); // damaged row: a secret kind on an indexed file is never a notice
    await write(OTHER, "notes/other.md", ["secret:private-key"], true); // another person, same source name
    // The check constraint of migration 042 accepts the new status; the row is not an 'error'.
    const row = await pgAdapter.holder.pool.query(
      `SELECT status, indexed_at, content_hash FROM ${STATUS} WHERE user_id = $1 AND filename = 'notes/deploy.md'`, [PERSON]);
    expect(row.rows).toEqual([{ status: "kept_out", indexed_at: null, content_hash: null }]);
    const status = await getReindexJobStatus(ENV, PERSON, JOB);
    expect(status?.source_screening).toEqual({
      kept_out: [{ path: "notes/deploy.md", kinds: ["database-url", "url-credentials"] }],
      kept_out_total: 1,
      notices: { email: 1, "high-entropy-string": 1, phone: 1 },
    });
    // The secret removed from the file: the next run indexes it and the kept-out entry is gone.
    await write(PERSON, "notes/deploy.md", []);
    const after = await getReindexJobStatus(ENV, PERSON, JOB);
    expect(after?.source_screening.kept_out_total).toBe(0);
    expect(after?.source_screening.kept_out).toEqual([]);
  });

  it("defaults to no findings for rows written before migration 042 or by other writers", async () => {
    await pgAdapter.holder.pool.query(
      `INSERT INTO knowledge.file_index_status (user_id, source, filename, status) VALUES ($1, $2, 'old.md', 'indexed')`, [PERSON, SOURCE]);
    const status = await getReindexJobStatus(ENV, PERSON, JOB);
    expect(status?.source_screening).toEqual({ kept_out: [], kept_out_total: 0, notices: {} });
  });
});
