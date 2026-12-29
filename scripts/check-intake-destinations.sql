-- Local PostgreSQL probe on fictional data for migrations 036 (WP-589 D18 stage 2) and 044.
-- Order: apply 034, insert the fictional note_inbox rows below as the owner, apply 036 and 044, run this file.
--   INSERT INTO knowledge.note_inbox (user_id, source, path, enabled) VALUES
--     ('test-account-a', 'example/strategy', 'inbox/fleeting-notes.md', true),
--     ('test-account-c', 'example/strategy', './inbox/notes.md', true);  -- not copied: does not fit the rule
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL ROLE knowledge_notes;

DO $$
DECLARE
  user_a TEXT := 'test-account-a';
  user_b TEXT := 'test-account-b';
  rejected BOOLEAN;
BEGIN
  -- The quick-notes consent was copied in as an inbox destination with revision 1.
  PERFORM set_config('app.user_id', user_a, true);
  ASSERT (SELECT count(*) FROM knowledge.intake_destinations) = 1;
  ASSERT (SELECT kind || ' ' || source || ' ' || path || ' ' || enabled
          FROM knowledge.intake_destinations) = 'inbox example/strategy inbox/fleeting-notes.md true';
  ASSERT (SELECT revision FROM knowledge.intake_destination_revisions) = 1;

  -- A change and the revision raise, as the store issues them.
  INSERT INTO knowledge.intake_destinations (user_id, kind, source, path, enabled)
  VALUES (user_a, 'wp_inbox', 'example/strategy', 'inbox/WP-589/INBOX.md', true);
  INSERT INTO knowledge.intake_destination_revisions AS r (user_id, revision) VALUES (user_a, 1)
  ON CONFLICT (user_id) DO UPDATE SET revision = r.revision + 1;
  ASSERT (SELECT revision FROM knowledge.intake_destination_revisions) = 2;

  -- Another person sees nothing of user A and cannot write rows in A's name.
  PERFORM set_config('app.user_id', user_b, true);
  ASSERT (SELECT count(*) FROM knowledge.intake_destinations) = 0;
  ASSERT (SELECT count(*) FROM knowledge.intake_destination_revisions) = 0;
  BEGIN
    INSERT INTO knowledge.intake_destinations (user_id, kind, source, path, enabled)
    VALUES (user_a, 'memory_note', 'example/memory', '', true);
    rejected := false;
  EXCEPTION WHEN insufficient_privilege THEN
    rejected := true;
  END;
  ASSERT rejected, 'row level security must refuse a row in another person''s name';

  -- Without app.user_id nothing is visible.
  PERFORM set_config('app.user_id', '', true);
  ASSERT (SELECT count(*) FROM knowledge.intake_destinations) = 0;

  -- Path shapes are enforced by the table too.
  PERFORM set_config('app.user_id', user_a, true);
  INSERT INTO knowledge.intake_destinations (user_id, kind, source, path, enabled)
  VALUES (user_a, 'wp_inbox', 'example/strategy', 'inbox/WP-007/INBOX.md', true),
         (user_a, 'wp_inbox', 'example/strategy', 'inbox/WP-034/INBOX.md', true);
  BEGIN
    INSERT INTO knowledge.intake_destinations (user_id, kind, source, path, enabled)
    VALUES (user_a, 'wp_inbox', 'example/strategy', 'inbox/WP-0589/INBOX.md', true);
    rejected := false;
  EXCEPTION WHEN check_violation THEN
    rejected := true;
  END;
  ASSERT rejected, 'a work product number padded beyond three digits must be refused';
  BEGIN
    INSERT INTO knowledge.intake_destinations (user_id, kind, source, path, enabled)
    VALUES (user_a, 'wp_inbox', 'example/strategy', 'inbox/WP-000/INBOX.md', true);
    rejected := false;
  EXCEPTION WHEN check_violation THEN
    rejected := true;
  END;
  ASSERT rejected, 'a work product number of zeros must be refused';
  BEGIN
    INSERT INTO knowledge.intake_destinations (user_id, kind, source, path, enabled)
    VALUES (user_a, 'wp_inbox', 'example/strategy', 'inbox/WP-01/INBOX.md', true);
    rejected := false;
  EXCEPTION WHEN check_violation THEN
    rejected := true;
  END;
  ASSERT rejected, 'a work product number padded to two digits must be refused';
  BEGIN
    INSERT INTO knowledge.intake_destinations (user_id, kind, source, path, enabled)
    VALUES (user_a, 'memory_note', 'example/memory', 'notes/a.md', true);
    rejected := false;
  EXCEPTION WHEN check_violation THEN
    rejected := true;
  END;
  ASSERT rejected, 'a memory_note destination carries no path';
  BEGIN
    INSERT INTO knowledge.intake_destinations (user_id, kind, source, path, enabled)
    VALUES (user_a, 'inbox', 'example/strategy', 'inbox/../secrets.md', true);
    rejected := false;
  EXCEPTION WHEN check_violation THEN
    rejected := true;
  END;
  ASSERT rejected, 'an inbox path escaping its folder must be refused';
  BEGIN
    INSERT INTO knowledge.intake_destinations (user_id, kind, source, path, enabled)
    VALUES (user_a, 'inbox', 'example/strategy', 'inbox//notes.md', true);
    rejected := false;
  EXCEPTION WHEN check_violation THEN
    rejected := true;
  END;
  ASSERT rejected, 'a doubled slash must be refused, as the code refuses it';
  BEGIN
    INSERT INTO knowledge.intake_destinations (user_id, kind, source, path, enabled)
    VALUES (user_a, 'persona', 'example/persona', 'card.md', true);
    rejected := false;
  EXCEPTION WHEN check_violation THEN
    rejected := true;
  END;
  ASSERT rejected, 'an unknown destination kind must be refused';

  -- The notes role cannot delete: switching off is the only way to remove a destination.
  BEGIN
    DELETE FROM knowledge.intake_destinations WHERE user_id = user_a;
    rejected := false;
  EXCEPTION WHEN insufficient_privilege THEN
    rejected := true;
  END;
  ASSERT rejected, 'the notes role must have no DELETE right';
END $$;

ROLLBACK;
\echo 'check-intake-destinations: all assertions held'
