// Postgres store for the destinations a person enabled (WP-589 D18 stage 2, migration 036).
//
// Same protection as the notes store: every statement runs through withUserContext()
// (app.user_id for the transaction) and the narrow knowledge_notes role, and also filters
// user_id explicitly. The list and its revision are read by ONE statement (one point in
// time even at READ COMMITTED), and every change raises the revision in the same
// transaction, so a snapshot never pairs an old list with a new revision.

import type { Pool } from "@neondatabase/serverless";
import { getKnowledgeSchema } from "../utils/db.js";
import {
  createDestinationSnapshot,
  inboxDestinationFromNoteInbox,
  type DestinationKind,
  type DestinationSnapshot,
  type EnabledDestination,
  InvalidDestinationSnapshot,
  isVerifiedOwner,
  validateDestinationEntry,
  type VerifiedOwner,
} from "./intake-destinations.js";
import { noteTables, notesRoleRunner, upsertNoteInbox, type NotesSql, type NoteStoreEnv } from "./notes-store.js";
import type { NoteInbox, NoteStore } from "./notes.js";

type Row = Record<string, unknown>;

export interface DestinationList {
  readonly accountId: string;
  /** "0" while the person has never changed the list. */
  readonly revision: string;
  readonly entries: readonly EnabledDestination[];
}

export interface DestinationStore {
  list(): Promise<DestinationList>;
  /** Enables or switches off one destination; returns the new revision. */
  set(entry: EnabledDestination): Promise<string>;
}

export function destinationTables(env: NoteStoreEnv): { destinations: string; revisions: string } {
  const schema = getKnowledgeSchema(env);
  return { destinations: `${schema}.intake_destinations`, revisions: `${schema}.intake_destination_revisions` };
}

// memory_note has no file path of its own (any note in notes/); the table stores it as ''.
const toStoredPath = (entry: EnabledDestination) => (entry.kind === "memory_note" ? "" : entry.path ?? "");

function toEntry(row: Row): EnabledDestination {
  const kind = String(row.kind) as DestinationKind;
  const base = { kind, source: String(row.source), enabled: row.enabled === true };
  return kind === "memory_note" ? base : { ...base, path: String(row.path) };
}

function parseEntries(value: unknown): Row[] {
  return (typeof value === "string" ? JSON.parse(value) : value ?? []) as Row[];
}

export function createPgDestinationStore(env: NoteStoreEnv, owner: VerifiedOwner, pool: Pool): DestinationStore {
  if (!env.DATABASE_URL) throw new Error("DATABASE_URL is required for the destination store");
  // A hand-built identity would let a caller read or change another person's list.
  if (!isVerifiedOwner(owner)) throw new Error("Destination store needs an identity issued by verifyOwner");
  const userId = owner.accountId;
  const tables = destinationTables(env);
  const run = notesRoleRunner(env.DATABASE_URL, userId, pool);

  return {
    async list() {
      return run(async sql => {
        // An aggregate without GROUP BY returns one row even for an empty list.
        const rows = await sql<Row>`
          SELECT
            (SELECT revision FROM ${sql.unsafe(tables.revisions)} WHERE user_id = ${userId}) AS revision,
            COALESCE(json_agg(json_build_object('kind', d.kind, 'source', d.source, 'path', d.path, 'enabled', d.enabled)
                              ORDER BY d.kind, d.source, d.path), '[]'::json) AS entries
          FROM ${sql.unsafe(tables.destinations)} d
          WHERE d.user_id = ${userId}`;
        const row = rows[0] ?? {};
        return {
          accountId: userId,
          revision: row.revision === null || row.revision === undefined ? "0" : String(row.revision),
          entries: parseEntries(row.entries).map(toEntry),
        };
      });
    },

    async set(input) {
      // The same rule as the snapshot: a row the code would refuse never reaches the table.
      const entry = validateDestinationEntry(input);
      return run(async sql => {
        await sql`
          INSERT INTO ${sql.unsafe(tables.destinations)} (user_id, kind, source, path, enabled, updated_at)
          VALUES (${userId}, ${entry.kind}, ${entry.source}, ${toStoredPath(entry)}, ${entry.enabled}, NOW())
          ON CONFLICT (user_id, kind, source, path) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = NOW()`;
        const revision = await sql<Row>`
          INSERT INTO ${sql.unsafe(tables.revisions)} AS r (user_id, revision, updated_at)
          VALUES (${userId}, 1, NOW())
          ON CONFLICT (user_id) DO UPDATE SET revision = r.revision + 1, updated_at = NOW()
          RETURNING revision`;
        return String(revision[0].revision);
      });
    },
  };
}

async function raiseRevision(sql: NotesSql, table: string, userId: string): Promise<void> {
  await sql`
    INSERT INTO ${sql.unsafe(table)} AS r (user_id, revision, updated_at)
    VALUES (${userId}, 1, NOW())
    ON CONFLICT (user_id) DO UPDATE SET revision = r.revision + 1, updated_at = NOW()`;
}

/**
 * Saves the quick-notes consent and, in the SAME transaction, makes the person's inbox
 * destinations equal to it ("note_inbox wins", WP-589 D18): every other inbox row is switched off
 * and the note_inbox target, in canonical form, gets note_inbox's enabled. A note_inbox path that
 * does not fit the destination rule switches every inbox row off. note_inbox itself is stored
 * exactly as before (the same statement as the notes store), so quick notes do not change; if the
 * intake tables are missing the whole setting fails and nothing is saved.
 */
export function createSyncedNoteInboxSetter(env: NoteStoreEnv, userId: string, pool: Pool): NoteStore["setInbox"] {
  if (!env.DATABASE_URL) throw new Error("DATABASE_URL is required for the note inbox sync");
  if (!userId) throw new Error("The note inbox sync needs the signed-in account");
  const notes = noteTables(env);
  const tables = destinationTables(env);
  const run = notesRoleRunner(env.DATABASE_URL, userId, pool);
  return (inbox: Omit<NoteInbox, "updatedAt">) => run(async sql => {
    const saved = await upsertNoteInbox(sql, notes.inbox, userId, inbox);
    const mirror = inboxDestinationFromNoteInbox(saved);
    if (mirror) {
      await sql`
        UPDATE ${sql.unsafe(tables.destinations)} SET enabled = FALSE, updated_at = NOW()
        WHERE user_id = ${userId} AND kind = 'inbox' AND enabled AND NOT (source = ${mirror.source} AND path = ${mirror.path})`;
      await sql`
        INSERT INTO ${sql.unsafe(tables.destinations)} (user_id, kind, source, path, enabled, updated_at)
        VALUES (${userId}, 'inbox', ${mirror.source}, ${mirror.path}, ${mirror.enabled}, NOW())
        ON CONFLICT (user_id, kind, source, path) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = NOW()`;
    } else {
      await sql`
        UPDATE ${sql.unsafe(tables.destinations)} SET enabled = FALSE, updated_at = NOW()
        WHERE user_id = ${userId} AND kind = 'inbox' AND enabled`;
    }
    await raiseRevision(sql, tables.revisions, userId);
    return saved;
  });
}

/**
 * Switching quick notes off must always work: if the aligned save fails (the intake tables are
 * missing, any other error) and the request revokes the consent, note_inbox is saved through the
 * ordinary path. The inbox destination may then stay enabled, but the "sent" mark also requires
 * note_inbox enabled for the file, so the new tool's inbox writes stop anyway. Enabling with a
 * failed alignment still fails loudly.
 */
export function withRevokeFallback(synced: NoteStore["setInbox"], plain: NoteStore["setInbox"]): NoteStore["setInbox"] {
  return async inbox => {
    try {
      return await synced(inbox);
    } catch (error) {
      if (inbox.enabled) throw error;
      // Only the error class: the message may carry the path.
      console.error(JSON.stringify({ event: "note_inbox_sync_failed_revoke_saved", error: error instanceof Error ? error.name : "unknown" }));
      return plain(inbox);
    }
  };
}

/**
 * Reads the person's list and builds the snapshot reviewIntake accepts; refuses a list read for
 * another account. A stored row the code refuses (left from before the shared rule) is left out
 * of the snapshot, so it admits nothing, and the other destinations keep working; only the count
 * is logged, never the row.
 */
export async function loadDestinationSnapshot(store: DestinationStore, owner: VerifiedOwner): Promise<DestinationSnapshot> {
  const list = await store.list();
  if (list.accountId !== owner.accountId) throw new Error("Destination list belongs to another account");
  const valid: EnabledDestination[] = [];
  let skipped = 0;
  for (const entry of list.entries) {
    try {
      valid.push(validateDestinationEntry(entry));
    } catch (error) {
      if (!(error instanceof InvalidDestinationSnapshot)) throw error;
      skipped++;
    }
  }
  if (skipped) console.warn("[intake-destinations] skipped invalid stored destinations", { skipped });
  return createDestinationSnapshot(owner, list.revision, valid);
}
