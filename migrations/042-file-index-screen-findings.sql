-- WP-589 F31 slice 2, part 2 (DP.ARCH.015 §3.4): the secret and sensitivity screen of an open
-- repository at indexing time.
--   screen_findings: kinds found in the file (e.g. secret:database-url, email, phone,
--     high-entropy-string), never the matched text.
--   status 'kept_out': the file has a suspected secret and is kept out of the index. A policy
--     decision, not a failure, so it is not 'error' (nothing that retries or alarms on 'error'
--     picks it up). Files with other kinds stay 'indexed' and the kinds are shown to the owner.
-- Apply before deploying the code that writes the column and the status: until then every
-- status write of a rebuild fails and the whole file transaction rolls back.
BEGIN;

ALTER TABLE knowledge.file_index_status
  ADD COLUMN IF NOT EXISTS screen_findings TEXT[] NOT NULL DEFAULT '{}';

ALTER TABLE knowledge.file_index_status DROP CONSTRAINT IF EXISTS file_index_status_status_check;
ALTER TABLE knowledge.file_index_status
  ADD CONSTRAINT file_index_status_status_check CHECK (status IN ('indexed', 'error', 'kept_out'));

COMMIT;
