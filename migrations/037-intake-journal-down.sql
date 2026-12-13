-- Roll back 037 (WP-589 D18 stage 2). Restores the 034 shape of note_operations.
-- A write still waiting for confirmation was never sent: it is closed as failed, so the old status
-- rule fits again. Rows of other destination kinds stay; the quick-notes code reads them only by
-- their own operation id, and their undo still goes to the target pinned in the row.
BEGIN;
SET LOCAL lock_timeout = '5s';

UPDATE knowledge.note_operations
SET status = 'failed', failure = 'confirmation not given before rollback of migration 037', updated_at = NOW()
WHERE status = 'awaiting_confirmation';

ALTER TABLE knowledge.note_operations
  DROP CONSTRAINT IF EXISTS note_operations_awaiting_unsent_check,
  DROP CONSTRAINT IF EXISTS note_operations_screen_rules_version_check,
  DROP CONSTRAINT IF EXISTS note_operations_request_ids_check,
  DROP CONSTRAINT IF EXISTS note_operations_snapshot_revision_check,
  DROP CONSTRAINT IF EXISTS note_operations_route_check,
  DROP CONSTRAINT IF EXISTS note_operations_destination_kind_check,
  DROP CONSTRAINT IF EXISTS note_operations_status_check;

ALTER TABLE knowledge.note_operations
  ADD CONSTRAINT note_operations_status_check CHECK (status IN ('processing', 'done', 'failed', 'undone'));

ALTER TABLE knowledge.note_operations
  DROP COLUMN IF EXISTS screen_rules_version,
  DROP COLUMN IF EXISTS gateway_request_id,
  DROP COLUMN IF EXISTS client_request_id,
  DROP COLUMN IF EXISTS route,
  DROP COLUMN IF EXISTS snapshot_revision,
  DROP COLUMN IF EXISTS destination_kind;

COMMIT;
