// Postgres store for quick notes (WP-262 F4 stage 2, migration 034).
//
// Unlike the other personal-DB tables (no RLS by DRR-f97-2), these two tables are
// ENABLE + FORCE ROW LEVEL SECURITY — the pilot's security condition 1b in the
// ArchGate record. Every statement therefore runs through withUserContext(), which
// sets app.user_id for the transaction, switches to the notes role, and also filters
// user_id explicitly.

import type { Pool } from "@neondatabase/serverless";
import { withUserContext } from "../rls.js";
import { getKnowledgeSchema } from "../utils/db.js";
import type { NoteInbox, NoteOperationRow, NoteStore, NoteTargetRef } from "./notes.js";
import { NOTE_LEASE_MS } from "./notes.js";

export interface NoteStoreEnv {
  DATABASE_URL?: string;
  KNOWLEDGE_DB_SCHEMA?: string;
}

type Row = Record<string, unknown>;

function toDate(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value : new Date(String(value));
}

export function toNoteOperation(row: Row): NoteOperationRow {
  return {
    markerId: String(row.marker_id),
    fingerprint: String(row.fingerprint),
    status: row.status as NoteOperationRow["status"],
    target: { source: String(row.target_source), path: String(row.target_path) },
    startedAt: toDate(row.started_at) as Date,
    leaseToken: (row.lease_token as string | null) ?? null,
    leaseUntil: toDate(row.lease_until),
    sentAt: toDate(row.sent_at),
    blockHash: (row.block_hash as string | null) ?? null,
    fileSha: (row.file_sha as string | null) ?? null,
    url: (row.url as string | null) ?? null,
    failure: (row.failure as string | null) ?? null,
    removedAfterWrite: row.removed_after_write === true,
  };
}

function toInbox(row: Row): NoteInbox {
  return {
    source: String(row.source),
    path: String(row.path),
    enabled: row.enabled === true,
    updatedAt: toDate(row.updated_at) as Date,
  };
}

/** The tagged-template client one notes-role transaction gets. */
export type NotesSql = Parameters<Parameters<typeof withUserContext>[2]>[0];

/** The one statement that saves the quick-notes consent; shared with the intake sync (WP-589 D18). */
export async function upsertNoteInbox(sql: NotesSql, table: string, userId: string, inbox: Omit<NoteInbox, "updatedAt">): Promise<NoteInbox> {
  const rows = await sql<Row>`
    INSERT INTO ${sql.unsafe(table)} (user_id, source, path, enabled, updated_at)
    VALUES (${userId}, ${inbox.source}, ${inbox.path}, ${inbox.enabled}, NOW())
    ON CONFLICT (user_id) DO UPDATE
      SET source = EXCLUDED.source, path = EXCLUDED.path, enabled = EXCLUDED.enabled, updated_at = NOW()
    RETURNING source, path, enabled, updated_at`;
  return toInbox(rows[0]);
}

/** NOLOGIN, NOBYPASSRLS role created by migration 034; owns no tables, has rights only on the notes tables. */
export const NOTES_DB_ROLE = "knowledge_notes";

export function noteTables(env: NoteStoreEnv): { inbox: string; operations: string } {
  const schema = getKnowledgeSchema(env);
  return { inbox: `${schema}.note_inbox`, operations: `${schema}.note_operations` };
}

/**
 * Runs one transaction for one account as the narrow notes role, so row level security applies
 * even when the service connects as the database owner (which bypasses it). If the service's
 * login role is not a member of that role, the switch fails loudly instead of running unprotected.
 */
export function notesRoleRunner(connectionString: string, userId: string, pool: Pool) {
  return <T>(fn: Parameters<typeof withUserContext<T>>[2]) => withUserContext(connectionString, userId, async sql => {
    await sql`SET LOCAL ROLE ${sql.unsafe(NOTES_DB_ROLE)}`;
    return fn(sql);
  }, pool);
}

export function createPgNoteStore(env: NoteStoreEnv, userId: string, pool: Pool): NoteStore {
  if (!env.DATABASE_URL) throw new Error("DATABASE_URL is required for the note store");
  const tables = noteTables(env);
  const run = notesRoleRunner(env.DATABASE_URL, userId, pool);

  return {
    async getInbox() {
      const rows = await run(sql => sql<Row>`
        SELECT source, path, enabled, updated_at FROM ${sql.unsafe(tables.inbox)} WHERE user_id = ${userId}`);
      return rows[0] ? toInbox(rows[0]) : null;
    },

    async setInbox(inbox) {
      return run(sql => upsertNoteInbox(sql, tables.inbox, userId, inbox));
    },

    async getOperation(markerId) {
      const rows = await run(sql => sql<Row>`
        SELECT * FROM ${sql.unsafe(tables.operations)} WHERE user_id = ${userId} AND marker_id = ${markerId}`);
      return rows[0] ? toNoteOperation(rows[0]) : null;
    },

    async claim({ markerId, fingerprint, target, leaseToken, now }: {
      markerId: string; fingerprint: string; target: NoteTargetRef; leaseToken: string; now: Date;
    }) {
      const leaseUntil = new Date(now.getTime() + NOTE_LEASE_MS);
      return run(async sql => {
        // Insert, or take over a processing row whose lease expired before anything was sent.
        const claimed = await sql<Row>`
          INSERT INTO ${sql.unsafe(tables.operations)} AS o
            (user_id, marker_id, fingerprint, status, target_source, target_path, started_at, lease_token, lease_until, updated_at)
          VALUES (${userId}, ${markerId}, ${fingerprint}, 'processing', ${target.source}, ${target.path}, ${now}, ${leaseToken}, ${leaseUntil}, NOW())
          ON CONFLICT (user_id, marker_id) DO UPDATE
            SET lease_token = EXCLUDED.lease_token, lease_until = EXCLUDED.lease_until, updated_at = NOW()
            WHERE o.status = 'processing' AND o.sent_at IS NULL AND o.fingerprint = EXCLUDED.fingerprint
              AND (o.lease_until IS NULL OR o.lease_until < ${now})
          RETURNING *`;
        if (claimed[0]) return { claimed: true, row: toNoteOperation(claimed[0]) };
        const existing = await sql<Row>`
          SELECT * FROM ${sql.unsafe(tables.operations)} WHERE user_id = ${userId} AND marker_id = ${markerId}`;
        return { claimed: false, row: toNoteOperation(existing[0]) };
      });
    },

    async markSent(markerId, leaseToken, blockHash, now) {
      return run(async sql => {
        // Lock the row first, so a lost lease is never reported as revoked consent.
        const held = await sql<Row>`
          SELECT marker_id FROM ${sql.unsafe(tables.operations)}
          WHERE user_id = ${userId} AND marker_id = ${markerId} AND lease_token = ${leaseToken}
            AND status = 'processing' AND lease_until > ${now}
          FOR UPDATE`;
        if (!held[0]) return "lease_lost" as const;
        const sent = await sql<Row>`
          UPDATE ${sql.unsafe(tables.operations)} AS o
          SET sent_at = ${now}, block_hash = ${blockHash}, updated_at = NOW()
          WHERE o.user_id = ${userId} AND o.marker_id = ${markerId} AND o.lease_token = ${leaseToken}
            AND EXISTS (SELECT 1 FROM ${sql.unsafe(tables.inbox)} i WHERE i.user_id = o.user_id AND i.enabled)
          RETURNING o.marker_id`;
        return sent[0] ? "sent" as const : "consent_revoked" as const;
      });
    },

    async clearSent(markerId, leaseToken) {
      await run(sql => sql`
        UPDATE ${sql.unsafe(tables.operations)} SET sent_at = NULL, updated_at = NOW()
        WHERE user_id = ${userId} AND marker_id = ${markerId} AND lease_token = ${leaseToken} AND status = 'processing'`);
    },

    async releaseLease(markerId, leaseToken) {
      await run(sql => sql`
        UPDATE ${sql.unsafe(tables.operations)} SET lease_token = NULL, lease_until = NULL, updated_at = NOW()
        WHERE user_id = ${userId} AND marker_id = ${markerId} AND lease_token = ${leaseToken}`);
    },

    async finishHeld(markerId, leaseToken, outcome) {
      await run(sql => sql`
        UPDATE ${sql.unsafe(tables.operations)}
        SET status = ${outcome.status}, block_hash = COALESCE(${outcome.blockHash ?? null}, block_hash),
            file_sha = ${outcome.fileSha ?? null}, url = ${outcome.url ?? null}, failure = ${outcome.failure ?? null},
            removed_after_write = ${outcome.removedAfterWrite === true},
            lease_token = NULL, lease_until = NULL, updated_at = NOW()
        WHERE user_id = ${userId} AND marker_id = ${markerId} AND status = 'processing' AND lease_token = ${leaseToken}`);
    },

    async finishResolved(markerId, now, outcome) {
      await run(sql => sql`
        UPDATE ${sql.unsafe(tables.operations)}
        SET status = ${outcome.status}, block_hash = COALESCE(${outcome.blockHash ?? null}, block_hash),
            file_sha = ${outcome.fileSha ?? null}, url = ${outcome.url ?? null}, failure = ${outcome.failure ?? null},
            removed_after_write = ${outcome.removedAfterWrite === true},
            lease_token = NULL, lease_until = NULL, updated_at = NOW()
        WHERE user_id = ${userId} AND marker_id = ${markerId} AND status = 'processing'
          AND sent_at IS NOT NULL AND (lease_until IS NULL OR lease_until <= ${now})`);
    },

    async markUndone(markerId) {
      await run(sql => sql`
        UPDATE ${sql.unsafe(tables.operations)} SET status = 'undone', updated_at = NOW()
        WHERE user_id = ${userId} AND marker_id = ${markerId} AND status IN ('done', 'processing')`);
    },
  };
}
