-- 038: How an intake write was admitted, fixed when its row is created (WP-589 F29, D19 under the pilot's hybrid rule of 15.12)
--
-- Decision record: DS-my-strategy inbox/WP-589/Ф29/DRR-Д19-приём-записей.md (amended 16.12)
-- Peer session:    MC-sessions 2026-12/16/2026-12-16-04-wp589-intake-hybrid-name
--
--   admission — direct_typed: an inbox write from the assistant window whose program attested a text typed
--               by hand in full (written without asking); confirm: every other write (two steps).
--               NULL: rows written before this migration, including every quick note. The code never
--               starts a new physical write for an unsent intake row with NULL admission.
--
-- Additive only: the column is nullable, the quick-notes path (034) keeps working unchanged.
-- Apply BEFORE deploying the code that writes the column: until then every intake insert fails and
-- nothing is written (the intake tool is also off unless INTAKE_WRITE_ENABLED=1).
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'knowledge' AND table_name = 'note_operations' AND column_name = 'route'
  ) THEN
    RAISE EXCEPTION 'knowledge.note_operations.route is missing: apply migration 037 first';
  END IF;
END $$;

ALTER TABLE knowledge.note_operations
  ADD COLUMN IF NOT EXISTS admission TEXT;

ALTER TABLE knowledge.note_operations
  DROP CONSTRAINT IF EXISTS note_operations_admission_check;

ALTER TABLE knowledge.note_operations
  ADD CONSTRAINT note_operations_admission_check
    CHECK (admission IS NULL OR admission IN ('direct_typed', 'confirm'));

COMMENT ON COLUMN knowledge.note_operations.admission IS
  'WP-589 F29 (pilot 15.12, hybrid): direct_typed | confirm, fixed at creation; NULL for rows written before 038.';

COMMIT;
