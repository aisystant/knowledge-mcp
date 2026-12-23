-- Local PostgreSQL probe on fictional data for migration 041 (WP-589 F29).
-- Order: apply 034, 036, 037, 038, 041 to a throwaway database, then run this file.
\set ON_ERROR_STOP on

-- The table has no column that could hold the text or an address, ever: only this closed list.
DO $$
DECLARE
  unexpected TEXT;
BEGIN
  SELECT string_agg(column_name, ', ') INTO unexpected
  FROM information_schema.columns
  WHERE table_schema = 'knowledge' AND table_name = 'memory_note_acceptances'
    AND column_name NOT IN ('user_id', 'marker_id', 'source', 'note_id', 'file_sha', 'note_version',
      'requested_at', 'accepted_at', 'route');
  ASSERT unexpected IS NULL, 'unexpected memory_note_acceptances column(s): ' || unexpected;
END $$;

BEGIN;
SET LOCAL ROLE knowledge_notes;

DO $$
DECLARE
  user_a TEXT := 'test-account-a';
  user_b TEXT := 'test-account-b';
  note TEXT := 'mem_01M9GDD11C4H976P6ZR942YMD2';
  changed INTEGER;
  rejected BOOLEAN;
BEGIN
  PERFORM set_config('app.user_id', user_a, true);
  INSERT INTO knowledge.memory_note_acceptances (user_id, marker_id, source, note_id, file_sha, note_version, requested_at)
  VALUES (user_a, repeat('a', 32), 'example/memory', note, repeat('1', 40), 1, NOW());

  BEGIN
    INSERT INTO knowledge.memory_note_acceptances (user_id, marker_id, source, note_id, file_sha, note_version, requested_at, accepted_at)
    VALUES (user_a, repeat('b', 32), 'example/memory', note, repeat('1', 40), 1, NOW(), NOW());
    rejected := false;
  EXCEPTION WHEN insufficient_privilege THEN rejected := true;
  END;
  ASSERT rejected, 'a row must not be born accepted';

  BEGIN
    UPDATE knowledge.memory_note_acceptances SET file_sha = repeat('2', 40) WHERE marker_id = repeat('a', 32);
    rejected := false;
  EXCEPTION WHEN insufficient_privilege THEN rejected := true;
  END;
  ASSERT rejected, 'the requested version must not be replaceable';

  -- Another account neither sees nor accepts the row.
  PERFORM set_config('app.user_id', user_b, true);
  ASSERT (SELECT count(*) FROM knowledge.memory_note_acceptances) = 0;
  UPDATE knowledge.memory_note_acceptances SET accepted_at = NOW() WHERE marker_id = repeat('a', 32);
  GET DIAGNOSTICS changed = ROW_COUNT;
  ASSERT changed = 0, 'another account must not accept the row';
  BEGIN
    INSERT INTO knowledge.memory_note_acceptances (user_id, marker_id, source, note_id, file_sha, note_version, requested_at)
    VALUES (user_a, repeat('c', 32), 'example/memory', note, repeat('1', 40), 1, NOW());
    rejected := false;
  EXCEPTION WHEN insufficient_privilege THEN rejected := true;
  END;
  ASSERT rejected, 'a row in another person''s name must be refused';

  -- The owner accepts once; after that the row is final.
  PERFORM set_config('app.user_id', user_a, true);
  UPDATE knowledge.memory_note_acceptances SET accepted_at = NOW(), route = 'window' WHERE marker_id = repeat('a', 32);
  GET DIAGNOSTICS changed = ROW_COUNT;
  ASSERT changed = 1, 'the owner must be able to accept the requested version';
  UPDATE knowledge.memory_note_acceptances SET accepted_at = NOW() + interval '1 day', route = 'bot' WHERE marker_id = repeat('a', 32);
  GET DIAGNOSTICS changed = ROW_COUNT;
  ASSERT changed = 0, 'an accepted row must not change';

  BEGIN
    DELETE FROM knowledge.memory_note_acceptances WHERE user_id = user_a;
    rejected := false;
  EXCEPTION WHEN insufficient_privilege THEN rejected := true;
  END;
  ASSERT rejected, 'the notes role must have no DELETE right';
END $$;

-- The data-erasure procedure works as the table owner, whose rows FORCE row level security also filters.
-- The probe's superuser bypasses policies, so a plain role owns the table until the rollback.
RESET ROLE;
CREATE ROLE probe_owner NOLOGIN NOBYPASSRLS;
GRANT USAGE, CREATE ON SCHEMA knowledge TO probe_owner;
ALTER TABLE knowledge.memory_note_acceptances OWNER TO probe_owner;
SET LOCAL ROLE probe_owner;
DO $$
DECLARE
  erased INTEGER;
BEGIN
  PERFORM set_config('app.user_id', 'test-account-b', true);
  DELETE FROM knowledge.memory_note_acceptances WHERE user_id = 'test-account-a';
  GET DIAGNOSTICS erased = ROW_COUNT;
  ASSERT erased = 0, 'erasing one account must not touch another';
  PERFORM set_config('app.user_id', 'test-account-a', true);
  DELETE FROM knowledge.memory_note_acceptances WHERE user_id = 'test-account-a';
  GET DIAGNOSTICS erased = ROW_COUNT;
  ASSERT erased = 1, 'the owner must be able to erase the account''s rows';
END $$;

ROLLBACK;
\echo 'check-memory-note-acceptances: all assertions held'
