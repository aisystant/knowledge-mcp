-- Local PostgreSQL probe on fictional data for migrations 037 and 038 (WP-589 D18 stage 2, F29).
-- Order: apply 034, 036 (see scripts/check-intake-destinations.sql), insert the fictional quick note below
-- as the owner BEFORE 037, apply 037 and 038, run this file:
--   INSERT INTO knowledge.note_operations (user_id, marker_id, fingerprint, status, target_source, target_path, started_at)
--   VALUES ('test-account-a', repeat('a', 32), repeat('0', 64), 'done', 'example/strategy', 'inbox/fleeting-notes.md', NOW());
\set ON_ERROR_STOP on

-- The journal has no column that could hold the text, ever: only this closed list of columns.
DO $$
DECLARE
  unexpected TEXT;
BEGIN
  SELECT string_agg(column_name, ', ') INTO unexpected
  FROM information_schema.columns
  WHERE table_schema = 'knowledge' AND table_name = 'note_operations'
    AND column_name NOT IN ('user_id', 'marker_id', 'fingerprint', 'status', 'target_source', 'target_path',
      'started_at', 'lease_token', 'lease_until', 'sent_at', 'block_hash', 'file_sha', 'url', 'failure',
      'removed_after_write', 'updated_at', 'destination_kind', 'snapshot_revision', 'route',
      'client_request_id', 'gateway_request_id', 'screen_rules_version', 'admission');
  ASSERT unexpected IS NULL, 'unexpected note_operations column(s): ' || unexpected;
END $$;

BEGIN;
SET LOCAL ROLE knowledge_notes;

DO $$
DECLARE
  user_a TEXT := 'test-account-a';
  user_b TEXT := 'test-account-b';
  rejected BOOLEAN;
BEGIN
  -- A quick note written before 037 reads as an inbox write without route or request ids.
  PERFORM set_config('app.user_id', user_a, true);
  ASSERT (SELECT destination_kind || ' ' || coalesce(route, '-') || ' ' || coalesce(snapshot_revision::text, '-')
          FROM knowledge.note_operations WHERE marker_id = repeat('a', 32)) = 'inbox - -';

  -- The quick-notes path still inserts without the new columns.
  INSERT INTO knowledge.note_operations (user_id, marker_id, fingerprint, status, target_source, target_path, started_at)
  VALUES (user_a, repeat('b', 32), repeat('1', 64), 'processing', 'example/strategy', 'inbox/fleeting-notes.md', NOW());
  ASSERT (SELECT destination_kind FROM knowledge.note_operations WHERE marker_id = repeat('b', 32)) = 'inbox';

  -- A work product inbox write waits for confirmation, then is promoted to processing by the store.
  INSERT INTO knowledge.note_operations (user_id, marker_id, fingerprint, status, target_source, target_path, started_at,
    destination_kind, snapshot_revision, route, client_request_id, gateway_request_id, screen_rules_version)
  VALUES (user_a, repeat('c', 32), repeat('2', 64), 'awaiting_confirmation', 'example/strategy', 'inbox/WP-589/INBOX.md',
    NOW(), 'wp_inbox', 3, 'window', 'client-req-1', 'gw-req-1', '2026-12-13.6');
  UPDATE knowledge.note_operations SET status = 'processing', lease_token = 'lease', lease_until = NOW() + interval '2 minutes'
  WHERE user_id = user_a AND marker_id = repeat('c', 32) AND status = 'awaiting_confirmation';
  ASSERT (SELECT status FROM knowledge.note_operations WHERE marker_id = repeat('c', 32)) = 'processing';

  -- Closed sets and shapes are enforced by the table.
  BEGIN
    INSERT INTO knowledge.note_operations (user_id, marker_id, fingerprint, status, target_source, target_path, started_at, route)
    VALUES (user_a, repeat('d', 32), repeat('3', 64), 'processing', 'example/strategy', 'inbox/fleeting-notes.md', NOW(), 'email');
    rejected := false;
  EXCEPTION WHEN check_violation THEN rejected := true;
  END;
  ASSERT rejected, 'an unknown route must be refused';
  BEGIN
    INSERT INTO knowledge.note_operations (user_id, marker_id, fingerprint, status, target_source, target_path, started_at, destination_kind)
    VALUES (user_a, repeat('d', 32), repeat('3', 64), 'processing', 'example/persona', 'card.md', NOW(), 'persona');
    rejected := false;
  EXCEPTION WHEN check_violation THEN rejected := true;
  END;
  ASSERT rejected, 'an unknown destination kind must be refused';
  BEGIN
    INSERT INTO knowledge.note_operations (user_id, marker_id, fingerprint, status, target_source, target_path, started_at, client_request_id)
    VALUES (user_a, repeat('d', 32), repeat('3', 64), 'processing', 'example/strategy', 'inbox/fleeting-notes.md', NOW(), 'free text with spaces');
    rejected := false;
  EXCEPTION WHEN check_violation THEN rejected := true;
  END;
  ASSERT rejected, 'a request id that could carry free text must be refused';
  BEGIN
    INSERT INTO knowledge.note_operations (user_id, marker_id, fingerprint, status, target_source, target_path, started_at, sent_at)
    VALUES (user_a, repeat('d', 32), repeat('3', 64), 'awaiting_confirmation', 'example/strategy', 'inbox/WP-1/INBOX.md', NOW(), NOW());
    rejected := false;
  EXCEPTION WHEN check_violation THEN rejected := true;
  END;
  ASSERT rejected, 'a write waiting for confirmation cannot be marked sent';
  BEGIN
    INSERT INTO knowledge.note_operations (user_id, marker_id, fingerprint, status, target_source, target_path, started_at)
    VALUES (user_a, repeat('d', 32), repeat('3', 64), 'queued', 'example/strategy', 'inbox/fleeting-notes.md', NOW());
    rejected := false;
  EXCEPTION WHEN check_violation THEN rejected := true;
  END;
  ASSERT rejected, 'an unknown status must be refused';

  -- 038: admission is direct_typed | confirm | NULL (rows before 038), nothing else.
  BEGIN
    INSERT INTO knowledge.note_operations (user_id, marker_id, fingerprint, status, target_source, target_path, started_at, admission)
    VALUES (user_a, repeat('f', 32), repeat('5', 64), 'processing', 'example/strategy', 'inbox/fleeting-notes.md', NOW(), 'other');
    rejected := false;
  EXCEPTION WHEN check_violation THEN rejected := true;
  END;
  ASSERT rejected, 'an unknown admission must be refused';

  -- Row level security still holds for the new rows.
  PERFORM set_config('app.user_id', user_b, true);
  ASSERT (SELECT count(*) FROM knowledge.note_operations) = 0;
  BEGIN
    INSERT INTO knowledge.note_operations (user_id, marker_id, fingerprint, status, target_source, target_path, started_at, destination_kind)
    VALUES (user_a, repeat('e', 32), repeat('4', 64), 'awaiting_confirmation', 'example/strategy', 'inbox/WP-1/INBOX.md', NOW(), 'wp_inbox');
    rejected := false;
  EXCEPTION WHEN insufficient_privilege THEN rejected := true;
  END;
  ASSERT rejected, 'row level security must refuse a row in another person''s name';

  -- The notes role still cannot delete journal rows.
  PERFORM set_config('app.user_id', user_a, true);
  BEGIN
    DELETE FROM knowledge.note_operations WHERE user_id = user_a;
    rejected := false;
  EXCEPTION WHEN insufficient_privilege THEN rejected := true;
  END;
  ASSERT rejected, 'the notes role must have no DELETE right';
END $$;

ROLLBACK;
\echo 'check-intake-journal: all assertions held'
