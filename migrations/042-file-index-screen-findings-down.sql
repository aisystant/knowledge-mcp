-- Reverts 042. Rows of kept-out files go: the old check does not allow 'kept_out', and the next
-- rebuild by the old code indexes those files again.
BEGIN;

DELETE FROM knowledge.file_index_status WHERE status = 'kept_out';
ALTER TABLE knowledge.file_index_status DROP CONSTRAINT IF EXISTS file_index_status_status_check;
ALTER TABLE knowledge.file_index_status
  ADD CONSTRAINT file_index_status_status_check CHECK (status IN ('indexed', 'error'));
ALTER TABLE knowledge.file_index_status DROP COLUMN IF EXISTS screen_findings;

COMMIT;
