-- Roll back 038 (WP-589 F29). Drops the admission column. Run only after the code that writes it is
-- rolled back: with the column gone every intake insert of that code fails and nothing is written.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE knowledge.note_operations
  DROP CONSTRAINT IF EXISTS note_operations_admission_check;

ALTER TABLE knowledge.note_operations
  DROP COLUMN IF EXISTS admission;

COMMIT;
