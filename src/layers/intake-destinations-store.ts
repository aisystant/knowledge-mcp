// Postgres store for the destinations a person enabled (WP-589 D18 stage 2, migration 036).
//
// Same protection as the notes store: every statement runs through withUserContext()
// (app.user_id for the transaction) and the narrow knowledge_notes role, and also filters
// user_id explicitly. The list and its revision are read in one transaction, and every
// change raises the revision in the same transaction, so a snapshot never mixes two states.

import type { Pool } from "@neondatabase/serverless";
import { withUserContext } from "../rls.js";
import { getKnowledgeSchema } from "../utils/db.js";
import {
  createDestinationSnapshot,
  type DestinationKind,
  type DestinationSnapshot,
  type EnabledDestination,
  isVerifiedOwner,
  type VerifiedOwner,
} from "./intake-destinations.js";
import { NOTES_DB_ROLE, type NoteStoreEnv } from "./notes-store.js";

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

export function createPgDestinationStore(env: NoteStoreEnv, owner: VerifiedOwner, pool: Pool): DestinationStore {
  if (!env.DATABASE_URL) throw new Error("DATABASE_URL is required for the destination store");
  // A hand-built identity would let a caller read or change another person's list.
  if (!isVerifiedOwner(owner)) throw new Error("Destination store needs an identity issued by verifyOwner");
  const connectionString = env.DATABASE_URL;
  const userId = owner.accountId;
  const tables = destinationTables(env);
  const run = <T>(fn: Parameters<typeof withUserContext<T>>[2]) => withUserContext(connectionString, userId, async sql => {
    await sql`SET LOCAL ROLE ${sql.unsafe(NOTES_DB_ROLE)}`;
    return fn(sql);
  }, pool);

  return {
    async list() {
      return run(async sql => {
        const entries = await sql<Row>`
          SELECT kind, source, path, enabled FROM ${sql.unsafe(tables.destinations)}
          WHERE user_id = ${userId} ORDER BY kind, source, path`;
        const revision = await sql<Row>`
          SELECT revision FROM ${sql.unsafe(tables.revisions)} WHERE user_id = ${userId}`;
        return { accountId: userId, revision: revision[0] ? String(revision[0].revision) : "0", entries: entries.map(toEntry) };
      });
    },

    async set(entry) {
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

/** Reads the person's list and builds the snapshot reviewIntake accepts; refuses a list read for another account. */
export async function loadDestinationSnapshot(store: DestinationStore, owner: VerifiedOwner): Promise<DestinationSnapshot> {
  const list = await store.list();
  if (list.accountId !== owner.accountId) throw new Error("Destination list belongs to another account");
  return createDestinationSnapshot(owner, list.revision, list.entries);
}
