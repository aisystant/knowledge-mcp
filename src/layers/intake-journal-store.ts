// Postgres journal for intake writes (WP-589 D18 stage 2, migration 037 on top of 034 and 036).
//
// The same table as quick notes (note_operations) and the same protection: every statement runs
// through withUserContext() (app.user_id for the transaction) as the narrow knowledge_notes role,
// and also filters user_id explicitly. The lease, "sent" undo and outcome steps are the quick-notes
// store's own; this store adds the confirmation row, a claim that can promote it, and a "sent" mark
// that re-checks THIS destination in intake_destinations (decision 2). For the inbox kind the same
// statement also requires the quick-notes consent (note_inbox) to be enabled for this very file
// ("note_inbox wins"): switching quick notes off stops the new tool's inbox writes too.

import type { Pool } from "@neondatabase/serverless";
import { NOTE_LEASE_MS, NOTE_RETRY_WINDOW_MS } from "./notes.js";
import { createPgNoteStore, noteTables, notesRoleRunner, toNoteOperation, type NoteStoreEnv } from "./notes-store.js";
import { destinationTables } from "./intake-destinations-store.js";
import { inboxDestinationFromNoteInbox, isVerifiedOwner, type DestinationKind, type VerifiedOwner } from "./intake-destinations.js";
import type { IntakeAdmission, IntakeJournal, IntakeOperationInput, IntakeOperationRow, IntakeRoute } from "./intake-write.js";

type Row = Record<string, unknown>;

function toIntakeOperation(row: Row): IntakeOperationRow {
  return {
    ...toNoteOperation(row),
    destinationKind: String(row.destination_kind ?? "inbox") as DestinationKind,
    snapshotRevision: row.snapshot_revision === null || row.snapshot_revision === undefined ? null : String(row.snapshot_revision),
    route: (row.route as IntakeRoute | null) ?? null,
    // Read as-is: an unexpected value is refused by continueExisting, never treated as direct.
    admission: (row.admission as IntakeAdmission | null) ?? null,
  };
}

export function createPgIntakeJournal(env: NoteStoreEnv, owner: VerifiedOwner, pool: Pool): IntakeJournal {
  if (!env.DATABASE_URL) throw new Error("DATABASE_URL is required for the intake journal");
  // A hand-built identity would let a caller read or write another person's journal.
  if (!isVerifiedOwner(owner)) throw new Error("Intake journal needs an identity issued by verifyOwner");
  const userId = owner.accountId;
  const { operations, inbox } = noteTables(env);
  const { destinations } = destinationTables(env);
  const run = notesRoleRunner(env.DATABASE_URL, userId, pool);
  const shared = createPgNoteStore(env, userId, pool);

  const selectOne = (markerId: string) => run(sql => sql<Row>`
    SELECT * FROM ${sql.unsafe(operations)} WHERE user_id = ${userId} AND marker_id = ${markerId}`);

  return {
    accountId: userId,
    clearSent: shared.clearSent,
    releaseLease: shared.releaseLease,
    finishHeld: shared.finishHeld,
    finishResolved: shared.finishResolved,
    markUndone: shared.markUndone,

    async getOperation(markerId) {
      const rows = await selectOne(markerId);
      return rows[0] ? toIntakeOperation(rows[0]) : null;
    },

    async requestConfirmation(input: IntakeOperationInput) {
      const created = await run(sql => sql<Row>`
        INSERT INTO ${sql.unsafe(operations)}
          (user_id, marker_id, fingerprint, status, target_source, target_path, started_at, updated_at,
           destination_kind, snapshot_revision, route, client_request_id, gateway_request_id, screen_rules_version, admission)
        VALUES (${userId}, ${input.markerId}, ${input.fingerprint}, 'awaiting_confirmation', ${input.target.source},
          ${input.target.path}, ${input.now}, NOW(), ${input.kind}, ${input.snapshotRevision}, ${input.route},
          ${input.clientRequestId}, ${input.gatewayRequestId}, ${input.screenRulesVersion}, 'confirm')
        ON CONFLICT (user_id, marker_id) DO NOTHING
        RETURNING *`);
      if (created[0]) return { created: true, row: toIntakeOperation(created[0]) };
      const existing = await selectOne(input.markerId);
      return { created: false, row: toIntakeOperation(existing[0]) };
    },

    async claim(input) {
      const leaseUntil = new Date(input.now.getTime() + NOTE_LEASE_MS);
      const windowStart = new Date(input.now.getTime() - NOTE_RETRY_WINDOW_MS);
      return run(async sql => {
        // Insert; or take over an unsent processing row whose lease expired; or, when confirming,
        // promote a row awaiting confirmation (the write starts now: its block shows this time).
        const claimed = await sql<Row>`
          INSERT INTO ${sql.unsafe(operations)} AS o
            (user_id, marker_id, fingerprint, status, target_source, target_path, started_at, lease_token, lease_until, updated_at,
             destination_kind, snapshot_revision, route, client_request_id, gateway_request_id, screen_rules_version, admission)
          VALUES (${userId}, ${input.markerId}, ${input.fingerprint}, 'processing', ${input.target.source}, ${input.target.path},
            ${input.now}, ${input.leaseToken}, ${leaseUntil}, NOW(), ${input.kind}, ${input.snapshotRevision}, ${input.route},
            ${input.clientRequestId}, ${input.gatewayRequestId}, ${input.screenRulesVersion}, ${input.admission})
          ON CONFLICT (user_id, marker_id) DO UPDATE
            SET status = 'processing', lease_token = EXCLUDED.lease_token, lease_until = EXCLUDED.lease_until,
                started_at = CASE WHEN o.status = 'awaiting_confirmation' THEN EXCLUDED.started_at ELSE o.started_at END,
                -- Admission never changes; a pre-038 row promoted by the person's confirmation becomes "confirm".
                admission = CASE WHEN o.status = 'awaiting_confirmation' THEN COALESCE(o.admission, 'confirm') ELSE o.admission END,
                snapshot_revision = EXCLUDED.snapshot_revision, screen_rules_version = EXCLUDED.screen_rules_version,
                gateway_request_id = COALESCE(o.gateway_request_id, EXCLUDED.gateway_request_id), updated_at = NOW()
            WHERE o.fingerprint = EXCLUDED.fingerprint AND (
              (o.status = 'processing' AND o.sent_at IS NULL AND (o.lease_until IS NULL OR o.lease_until < ${input.now})
                AND o.admission IN ('direct_typed', 'confirm'))
              OR (${input.confirming}::boolean AND o.status = 'awaiting_confirmation' AND o.started_at >= ${windowStart}))
          RETURNING *`;
        if (claimed[0]) return { claimed: true, row: toIntakeOperation(claimed[0]) };
        const existing = await sql<Row>`
          SELECT * FROM ${sql.unsafe(operations)} WHERE user_id = ${userId} AND marker_id = ${input.markerId}`;
        return { claimed: false, row: toIntakeOperation(existing[0]) };
      });
    },

    async markSent(markerId, leaseToken, blockHash, now) {
      return run(async sql => {
        // Lock the row first, so a lost lease is never reported as a switched-off destination.
        const held = await sql<Row>`
          SELECT marker_id, destination_kind, target_source, target_path FROM ${sql.unsafe(operations)}
          WHERE user_id = ${userId} AND marker_id = ${markerId} AND lease_token = ${leaseToken}
            AND status = 'processing' AND lease_until > ${now}
          FOR UPDATE`;
        if (!held[0]) return "lease_lost" as const;
        // "note_inbox wins": an inbox write needs the quick-notes consent enabled for this file. Its
        // stored path may be in a non-canonical form, so it is matched here and the exact stored
        // value is re-checked in the UPDATE below (one statement with the "sent" mark).
        let consent: { source: string; path: string } | null = null;
        if (held[0].destination_kind === "inbox") {
          const quick = await sql<Row>`SELECT source, path, enabled FROM ${sql.unsafe(inbox)} WHERE user_id = ${userId}`;
          const mirror = quick[0]
            ? inboxDestinationFromNoteInbox({ source: String(quick[0].source), path: String(quick[0].path), enabled: quick[0].enabled === true })
            : null;
          if (!mirror?.enabled || mirror.source !== held[0].target_source || mirror.path !== held[0].target_path) {
            return "consent_revoked" as const;
          }
          consent = { source: String(quick[0].source), path: String(quick[0].path) };
        }
        // Decision 2: stop only if the row's own destination was switched off (or removed);
        // other changes of the list do not matter here.
        const sent = await sql<Row>`
          UPDATE ${sql.unsafe(operations)} AS o
          SET sent_at = ${now}, block_hash = ${blockHash}, updated_at = NOW()
          WHERE o.user_id = ${userId} AND o.marker_id = ${markerId} AND o.lease_token = ${leaseToken}
            AND EXISTS (
              SELECT 1 FROM ${sql.unsafe(destinations)} d
              WHERE d.user_id = o.user_id AND d.kind = o.destination_kind AND d.source = o.target_source
                AND d.path = CASE WHEN o.destination_kind = 'memory_note' THEN '' ELSE o.target_path END
                AND d.enabled)
            AND (o.destination_kind <> 'inbox' OR EXISTS (
              SELECT 1 FROM ${sql.unsafe(inbox)} i
              WHERE i.user_id = o.user_id AND i.enabled AND i.source = ${consent?.source ?? null} AND i.path = ${consent?.path ?? null}))
          RETURNING o.marker_id`;
        return sent[0] ? "sent" as const : "consent_revoked" as const;
      });
    },
  };
}
