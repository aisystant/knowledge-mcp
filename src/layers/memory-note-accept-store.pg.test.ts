/**
 * The acceptance store against a REAL PostgreSQL (WP-589 F29, migration 041): the closed window, the
 * one-way acceptance and row level security under the notes role are invisible to the in-memory fake.
 * Skipped unless INTAKE_PG_URL is set; the database is prepared as in intake-journal-store.pg.test.ts,
 * plus migrations/041-memory-note-acceptances.sql.
 */
import type { Pool } from "@neondatabase/serverless";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { withUserContext } from "../rls.js";
import { NOTES_DB_ROLE } from "./notes-store.js";
import { verifyOwner } from "./intake-destinations.js";
import { createPgAcceptanceStore } from "./memory-note-accept-store.js";
import { NOTE_ID } from "../test-support/memory-note-fixtures.js";

const PG_URL = process.env.INTAKE_PG_URL;
const accounts = vi.hoisted(() => new Map<string, string>());

vi.mock("../auth.js", () => ({
  verifyJwtLocally: vi.fn(async (_oryUrl: string, token: string) => accounts.get(token) ?? null),
}));

const SOURCE = "example/memory";
const HOUR = 60 * 60 * 1000;

describe.skipIf(!PG_URL)("acceptance store on PostgreSQL", () => {
  let pool: Pool & { end(): Promise<void> };

  beforeAll(async () => {
    const url = new URL(PG_URL ?? "");
    if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(url.hostname)) throw new Error("INTAKE_PG_URL must be a loopback database");
    // Optional dependency, installed with --no-save only for this probe.
    const pg = await import("pg" as string);
    pool = new pg.default.Pool({ connectionString: PG_URL, max: 2 });
  });

  afterAll(async () => { await pool?.end(); });

  async function store() {
    const token = `token-${crypto.randomUUID()}`;
    accounts.set(token, `test-account-${crypto.randomUUID()}`);
    const owner = await verifyOwner("https://ory.example.test", token);
    if (!owner) throw new Error("fictional token refused");
    return createPgAcceptanceStore({ DATABASE_URL: PG_URL }, owner, pool);
  }

  const request = (requestedAt = new Date()) => ({
    markerId: crypto.randomUUID().replace(/-/g, ""), source: SOURCE, noteId: NOTE_ID, fileSha: "a".repeat(40), noteVersion: 3, requestedAt,
  });

  it("keeps the first request of a marker, accepts it once and lists the version only for its source", async () => {
    const acceptances = await store();
    const first = request();
    expect(await acceptances.getRequest(first.markerId)).toBeNull();
    expect(await acceptances.request(first)).toEqual(first);
    expect(await acceptances.request({ ...first, fileSha: "b".repeat(40) })).toEqual(first);
    expect(await acceptances.acceptedShas(SOURCE)).toEqual(new Set());
    const now = new Date(first.requestedAt.getTime() + HOUR);
    expect(await acceptances.accept(first.markerId, "window", now)).toBe(true);
    expect(await acceptances.accept(first.markerId, null, now)).toBe(false);
    expect(await acceptances.acceptedShas(SOURCE)).toEqual(new Set([first.fileSha]));
    expect(await acceptances.acceptedShas("example/other")).toEqual(new Set());
  });

  it("dates an acceptance confirmed by a slower clock at the request, not before it", async () => {
    const acceptances = await store();
    const row = request();
    await acceptances.request(row);
    expect(await acceptances.accept(row.markerId, null, new Date(row.requestedAt.getTime() - 1000))).toBe(true);
  });

  it("hides the rows by row level security itself, without the store's own user filter", async () => {
    const row = request();
    await (await store()).request(row);
    const seen = await withUserContext(PG_URL ?? "", "test-account-stranger", async sql => {
      await sql`SET LOCAL ROLE ${sql.unsafe(NOTES_DB_ROLE)}`;
      return sql<{ marker_id: string }>`SELECT marker_id FROM knowledge.memory_note_acceptances WHERE marker_id = ${row.markerId}`;
    }, pool);
    expect(seen).toEqual([]);
  });

  it("does not accept a request older than the confirmation window", async () => {
    const acceptances = await store();
    const old = request(new Date(Date.now() - 25 * HOUR));
    await acceptances.request(old);
    expect(await acceptances.accept(old.markerId, null, new Date())).toBe(false);
    expect(await acceptances.acceptedShas(SOURCE)).toEqual(new Set());
  });

  it("hides and protects one account's rows from another", async () => {
    const [a, b] = [await store(), await store()];
    const row = request();
    await a.request(row);
    expect(await b.getRequest(row.markerId)).toBeNull();
    expect(await b.accept(row.markerId, null, new Date())).toBe(false);
    expect(await a.accept(row.markerId, null, new Date())).toBe(true);
    expect(await b.acceptedShas(SOURCE)).toEqual(new Set());
  });
});
