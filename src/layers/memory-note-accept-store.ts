// Postgres store for accepted versions of memory note conclusions (WP-589 F29, migration 041).
// Same protection as the intake journal: every statement runs through withUserContext() as the
// narrow knowledge_notes role and also filters user_id explicitly.

import type { Pool } from "@neondatabase/serverless";
import { getKnowledgeSchema } from "../utils/db.js";
import { isVerifiedOwner, type VerifiedOwner } from "./intake-destinations.js";
import type { AcceptanceRequest, AcceptanceStore } from "./memory-note-accept.js";
import { NOTE_RETRY_WINDOW_MS } from "./notes.js";
import { notesRoleRunner, type NoteStoreEnv } from "./notes-store.js";

type Row = Record<string, unknown>;

function toRequest(row: Row): AcceptanceRequest {
  return {
    markerId: String(row.marker_id), source: String(row.source), noteId: String(row.note_id), fileSha: String(row.file_sha),
    noteVersion: Number(row.note_version), requestedAt: new Date(row.requested_at as string | Date),
  };
}

export function createPgAcceptanceStore(env: NoteStoreEnv, owner: VerifiedOwner, pool: Pool): AcceptanceStore {
  if (!env.DATABASE_URL) throw new Error("DATABASE_URL is required for the acceptance store");
  // A hand-built identity would let a caller accept in another person's name.
  if (!isVerifiedOwner(owner)) throw new Error("Acceptance store needs an identity issued by verifyOwner");
  const userId = owner.accountId;
  const table = `${getKnowledgeSchema(env)}.memory_note_acceptances`;
  const run = notesRoleRunner(env.DATABASE_URL, userId, pool);

  return {
    async acceptedShas(source) {
      const rows = await run(sql => sql<Row>`
        SELECT DISTINCT file_sha FROM ${sql.unsafe(table)}
        WHERE user_id = ${userId} AND source = ${source} AND accepted_at IS NOT NULL`);
      return new Set(rows.map(row => String(row.file_sha)));
    },

    async getRequest(markerId) {
      const rows = await run(sql => sql<Row>`SELECT * FROM ${sql.unsafe(table)} WHERE user_id = ${userId} AND marker_id = ${markerId}`);
      return rows[0] ? toRequest(rows[0]) : null;
    },

    async request(input) {
      return run(async sql => {
        await sql`
          INSERT INTO ${sql.unsafe(table)} (user_id, marker_id, source, note_id, file_sha, note_version, requested_at)
          VALUES (${userId}, ${input.markerId}, ${input.source}, ${input.noteId}, ${input.fileSha}, ${input.noteVersion}, ${input.requestedAt})
          ON CONFLICT (user_id, marker_id) DO NOTHING`;
        const rows = await sql<Row>`SELECT * FROM ${sql.unsafe(table)} WHERE user_id = ${userId} AND marker_id = ${input.markerId}`;
        return toRequest(rows[0]);
      });
    },

    async accept(markerId, route, now) {
      // Workers' clocks may differ by a moment: an acceptance is never dated before its request.
      const windowStart = new Date(now.getTime() - NOTE_RETRY_WINDOW_MS);
      const rows = await run(sql => sql<Row>`
        UPDATE ${sql.unsafe(table)} SET accepted_at = GREATEST(${now}::timestamptz, requested_at), route = ${route}
        WHERE user_id = ${userId} AND marker_id = ${markerId} AND accepted_at IS NULL AND requested_at >= ${windowStart}
        RETURNING marker_id`);
      return rows.length === 1;
    },
  };
}
