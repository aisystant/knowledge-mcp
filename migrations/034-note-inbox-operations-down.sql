-- Roll back 034 (WP-262 F4 stage 2). Drops the notes inbox setting, the operation log and
-- the notes role; notes already written stay in the people's own repositories.
BEGIN;
DROP TABLE IF EXISTS knowledge.note_operations;
DROP TABLE IF EXISTS knowledge.note_inbox;
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'knowledge_notes') THEN
    REVOKE USAGE ON SCHEMA knowledge FROM knowledge_notes;
    DROP ROLE knowledge_notes;
  END IF;
END $$;
COMMIT;
