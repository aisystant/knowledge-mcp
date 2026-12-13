-- 037: The quick-notes operation journal becomes the journal of the intake writes (WP-589 D18 stage 2, decision D19)
--
-- Decision record: DS-my-strategy inbox/WP-589/Ф29/DRR-Д19-приём-записей.md
-- Wiring design:   DS-my-strategy inbox/WP-589/Ф29/Д18-этап2-проект-подключения.md (pilot decisions 1-5, 13.12)
--
-- Additive only. Every new column is nullable or has a default, so rows written by the quick-notes
-- path (034) and that path itself keep working unchanged:
--   destination_kind     — inbox (default: every quick note) | wp_inbox | memory_note
--   snapshot_revision    — revision of the person's destination list the write was admitted under (audit only;
--                          the write is stopped only if THIS destination was switched off, decision 2)
--   route                — window | bot | voice | siri (decision 5, Codex's dissent of 07.12); NULL for old rows
--   client_request_id    — the calling client's own request id, when it sends one
--   gateway_request_id   — the gateway's X-Request-Id, to join with the gateway's admission journal
--   screen_rules_version — version of the content screen that admitted the text
-- and one status: awaiting_confirmation (decision 1) — a write outside the inbox waits for the person's
-- confirmation; the row holds only the request fingerprint, nothing is sent, no block hash.
--
-- The journal still has NO column for the text, and never will: the probe script fails if one appears.
--
-- Apply after 034 and 036, as the service's database user (the owner of note_operations):
--   psql "<personal DB, unpooled, service user>" -v ON_ERROR_STOP=1 -f migrations/037-intake-journal.sql
-- Probe on fictional data: scripts/check-intake-journal.sql
-- Roll back: migrations/037-intake-journal-down.sql

BEGIN;
-- Changing a constraint takes an exclusive lock on note_operations; behind a long transaction,
-- fail and retry instead of queueing quick notes.
SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF to_regclass('knowledge.note_operations') IS NULL THEN
    RAISE EXCEPTION 'knowledge.note_operations is missing: apply migration 034 first';
  END IF;
  IF to_regclass('knowledge.intake_destinations') IS NULL THEN
    RAISE EXCEPTION 'knowledge.intake_destinations is missing: apply migration 036 first';
  END IF;
END $$;

ALTER TABLE knowledge.note_operations
  ADD COLUMN IF NOT EXISTS destination_kind TEXT NOT NULL DEFAULT 'inbox',
  ADD COLUMN IF NOT EXISTS snapshot_revision BIGINT,
  ADD COLUMN IF NOT EXISTS route TEXT,
  ADD COLUMN IF NOT EXISTS client_request_id TEXT,
  ADD COLUMN IF NOT EXISTS gateway_request_id TEXT,
  ADD COLUMN IF NOT EXISTS screen_rules_version TEXT;

-- Dropped and added again, so a re-run converges to the same definitions.
ALTER TABLE knowledge.note_operations
  DROP CONSTRAINT IF EXISTS note_operations_status_check,
  DROP CONSTRAINT IF EXISTS note_operations_destination_kind_check,
  DROP CONSTRAINT IF EXISTS note_operations_route_check,
  DROP CONSTRAINT IF EXISTS note_operations_snapshot_revision_check,
  DROP CONSTRAINT IF EXISTS note_operations_request_ids_check,
  DROP CONSTRAINT IF EXISTS note_operations_screen_rules_version_check,
  DROP CONSTRAINT IF EXISTS note_operations_awaiting_unsent_check;

ALTER TABLE knowledge.note_operations
  ADD CONSTRAINT note_operations_status_check
    CHECK (status IN ('awaiting_confirmation', 'processing', 'done', 'failed', 'undone')),
  ADD CONSTRAINT note_operations_destination_kind_check
    CHECK (destination_kind IN ('inbox', 'wp_inbox', 'memory_note')),
  ADD CONSTRAINT note_operations_route_check
    CHECK (route IS NULL OR route IN ('window', 'bot', 'voice', 'siri')),
  ADD CONSTRAINT note_operations_snapshot_revision_check
    CHECK (snapshot_revision IS NULL OR snapshot_revision >= 0),
  -- Same shape as an operation id: short, no spaces, nothing that could carry free text.
  ADD CONSTRAINT note_operations_request_ids_check
    CHECK ((client_request_id IS NULL OR client_request_id ~ '^[A-Za-z0-9:._-]{1,128}$')
       AND (gateway_request_id IS NULL OR gateway_request_id ~ '^[A-Za-z0-9:._-]{1,128}$')),
  ADD CONSTRAINT note_operations_screen_rules_version_check
    CHECK (screen_rules_version IS NULL OR screen_rules_version ~ '^[A-Za-z0-9._-]{1,64}$'),
  -- A write waiting for confirmation was never sent and has no block.
  ADD CONSTRAINT note_operations_awaiting_unsent_check
    CHECK (status <> 'awaiting_confirmation' OR (sent_at IS NULL AND block_hash IS NULL));

COMMENT ON COLUMN knowledge.note_operations.destination_kind IS
  'WP-589 D19: kind of the destination the write goes to; inbox for every quick note.';
COMMENT ON COLUMN knowledge.note_operations.snapshot_revision IS
  'WP-589 D19: destination list revision the write was admitted under (audit; decision 2 stops a write only if its own destination was switched off).';
COMMENT ON COLUMN knowledge.note_operations.route IS
  'WP-589 D19 decision 5: entry route (window, bot, voice, siri); NULL for rows written before 037.';

COMMIT;
