-- Accept the inbox of a zero-padded work product folder (inbox/WP-034/INBOX.md).
--
-- The template and create_wp name work product folders with at least three digits, while migration
-- 036 allows only unpadded numbers in intake_destinations.path. Every existing row fits the wider
-- rule. Only the wp_inbox line differs from 036; the application checks the same shape.
--
-- Apply before deploying the code that accepts such paths: until then enabling a padded inbox fails.
-- Apply after 036, as the owner of intake_destinations (the service's database user that applied 036):
--   psql "<personal DB, unpooled, service user>" -v ON_ERROR_STOP=1 -f migrations/044-padded-wp-inbox-paths.sql
-- Roll back: migrations/044-padded-wp-inbox-paths-down.sql
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE knowledge.intake_destinations DROP CONSTRAINT IF EXISTS intake_destinations_path_shape;
ALTER TABLE knowledge.intake_destinations ADD CONSTRAINT intake_destinations_path_shape CHECK (
    (kind = 'memory_note' AND path = '') OR
    (kind = 'wp_inbox' AND path ~ '^inbox/WP-(0(0[1-9]|[1-9][0-9])|[1-9][0-9]{0,5})/INBOX\.md$') OR
    (kind = 'inbox' AND path <> '' AND path !~ '(^|/)\.' AND path !~ '^/' AND path !~ '//' AND path !~ '/$'
      AND position(chr(92) in path) = 0)
);
COMMIT;
