-- Roll back 039 (WP-589 F29). Roll back the code that reads the table first: without the table its
-- review, startup_preview and accept actions fail.
-- WARNING: this erases every recorded acceptance; export the table first. Notes are not touched, and
-- every conclusion returns to "under review".
BEGIN;
SET LOCAL lock_timeout = '5s';
DROP TABLE IF EXISTS knowledge.memory_note_acceptances;
COMMIT;
