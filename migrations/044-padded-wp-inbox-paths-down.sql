-- Roll back 044: new rows again accept only unpadded work product numbers. Roll back the code first.
-- NOT VALID keeps padded rows that people already enabled; they can no longer be changed.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE knowledge.intake_destinations DROP CONSTRAINT IF EXISTS intake_destinations_path_shape;
ALTER TABLE knowledge.intake_destinations ADD CONSTRAINT intake_destinations_path_shape CHECK (
    (kind = 'memory_note' AND path = '') OR
    (kind = 'wp_inbox' AND path ~ '^inbox/WP-[1-9][0-9]{0,5}/INBOX\.md$') OR
    (kind = 'inbox' AND path <> '' AND path !~ '(^|/)\.' AND path !~ '^/' AND path !~ '//' AND path !~ '/$'
      AND position(chr(92) in path) = 0)
) NOT VALID;
COMMIT;
