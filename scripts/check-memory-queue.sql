-- Local PostgreSQL probe on fictional data. Apply migration 035 first.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL ROLE knowledge_memory_queue;

DO $$
DECLARE
  first_receipt RECORD;
  receipt RECORD;
  user_a TEXT := 'test-account-a';
  user_b TEXT := 'test-account-b';
  op TEXT := 'operation-1';
  note TEXT := 'mem_01M9FE5E8T5V7S4YBSFSJPHZV5';
  codes TEXT[] := ARRAY['PROV_WP_MISSING'];
  body TEXT := 'Reviewed synthetic note';
BEGIN
  PERFORM set_config('app.account_id', user_a, true);
  SELECT * INTO first_receipt FROM knowledge.admit_memory_write(
    op, repeat('a', 64), codes, 'example/test-memory', 'main', note, NULL, body
  );
  ASSERT first_receipt.outcome = 'accepted' AND first_receipt.accepted_at IS NOT NULL;
  ASSERT (SELECT provenance_codes FROM knowledge.memory_admission WHERE operation_id = op) = codes;
  ASSERT (SELECT markdown FROM knowledge.memory_queue WHERE operation_id = op) = body;

  SELECT * INTO receipt FROM knowledge.admit_memory_write(
    op, repeat('a', 64), ARRAY[]::TEXT[], 'example/test-memory', 'main', note, NULL, 'New review text'
  );
  ASSERT receipt.outcome = 'replayed' AND receipt.accepted_at = first_receipt.accepted_at;
  ASSERT (SELECT provenance_codes FROM knowledge.memory_admission WHERE operation_id = op) = codes;
  ASSERT (SELECT markdown FROM knowledge.memory_queue WHERE operation_id = op) = body;

  SELECT * INTO receipt FROM knowledge.admit_memory_write(
    op, repeat('b', 64), codes, 'example/test-memory', 'main', note, NULL, 'Different request'
  );
  ASSERT receipt.outcome = 'conflict' AND receipt.accepted_at IS NULL;
  ASSERT (SELECT count(*) FROM knowledge.memory_queue) = 1;

  BEGIN
    PERFORM knowledge.admit_memory_write(
      'operation-failed', repeat('a', 64), codes, 'example/test-memory', 'main', 'invalid-note-id', NULL, body
    );
    RAISE EXCEPTION 'Invalid queue entry was accepted';
  EXCEPTION WHEN check_violation THEN
    ASSERT NOT EXISTS (SELECT FROM knowledge.memory_admission WHERE operation_id = 'operation-failed');
    ASSERT NOT EXISTS (SELECT FROM knowledge.memory_queue WHERE operation_id = 'operation-failed');
  END;

  PERFORM set_config('app.account_id', user_b, true);
  ASSERT NOT EXISTS (SELECT FROM knowledge.memory_queue WHERE operation_id = op);
  ASSERT NOT EXISTS (SELECT FROM knowledge.memory_admission WHERE operation_id = op);
  SELECT * INTO receipt FROM knowledge.admit_memory_write(
    op, repeat('b', 64), codes, 'example/test-memory', 'main', note, NULL, 'Account B'
  );
  ASSERT receipt.outcome = 'accepted';
  ASSERT (SELECT markdown FROM knowledge.memory_queue WHERE operation_id = op) = 'Account B';

  PERFORM set_config('app.account_id', '', true);
  ASSERT NOT EXISTS (SELECT FROM knowledge.memory_queue);
  ASSERT NOT EXISTS (SELECT FROM knowledge.memory_admission);
  BEGIN
    PERFORM knowledge.admit_memory_write(
      op, repeat('a', 64), codes, 'example/test-memory', 'main', note, NULL, body
    );
    RAISE EXCEPTION 'An admission without an account was accepted';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL; -- Expected: no authenticated account.
  END;
END;
$$;

ROLLBACK;
