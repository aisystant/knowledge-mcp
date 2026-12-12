-- WP-589 F29 D18: admission and receipt for the shared-memory queue.
-- Apply on the personal PostgreSQL database as the intended service login.
-- No service route uses these tables until the write review and access checks are wired.
BEGIN;

CREATE ROLE knowledge_memory_queue NOLOGIN NOBYPASSRLS NOSUPERUSER NOINHERIT;

-- Deliberately separate warning metadata from queued Markdown.
CREATE TABLE knowledge.memory_admission (
  user_id TEXT NOT NULL,
  operation_id TEXT NOT NULL CHECK (operation_id ~ '^[A-Za-z0-9:._-]{1,128}$'),
  fingerprint TEXT NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  provenance_codes TEXT[] NOT NULL,
  PRIMARY KEY (user_id, operation_id)
);

CREATE TABLE knowledge.memory_queue (
  user_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  target_source TEXT NOT NULL CHECK (target_source <> ''),
  target_branch TEXT NOT NULL CHECK (target_branch <> ''),
  note_id TEXT NOT NULL CHECK (note_id ~ '^mem_[0-9A-Z]{26}$'),
  expected_version TEXT CHECK (expected_version ~ '^[0-9a-f]{40}$'),
  markdown TEXT NOT NULL CHECK (octet_length(markdown) BETWEEN 1 AND 32768),
  accepted_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (user_id, operation_id),
  FOREIGN KEY (user_id, operation_id) REFERENCES knowledge.memory_admission (user_id, operation_id)
);

ALTER TABLE knowledge.memory_admission ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge.memory_admission FORCE ROW LEVEL SECURITY;
CREATE POLICY memory_admission_owner ON knowledge.memory_admission
  USING (user_id = nullif(current_setting('app.account_id', true), ''))
  WITH CHECK (user_id = nullif(current_setting('app.account_id', true), ''));

ALTER TABLE knowledge.memory_queue ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge.memory_queue FORCE ROW LEVEL SECURITY;
CREATE POLICY memory_queue_owner ON knowledge.memory_queue
  USING (user_id = nullif(current_setting('app.account_id', true), ''))
  WITH CHECK (user_id = nullif(current_setting('app.account_id', true), ''));

COMMENT ON TABLE knowledge.memory_admission IS
  'Admission fingerprint and provenance warning codes only. No text, titles, or source references.';

CREATE FUNCTION knowledge.admit_memory_write(
  operation TEXT, request_fingerprint TEXT, codes TEXT[], repository TEXT, branch TEXT,
  note TEXT, previous_version TEXT, reviewed_markdown TEXT
)
RETURNS TABLE (outcome TEXT, accepted_at TIMESTAMPTZ)
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog
AS $$
DECLARE
  account TEXT := nullif(current_setting('app.account_id', true), '');
  previous_fingerprint TEXT;
  receipt_time TIMESTAMPTZ;
BEGIN
  IF account IS NULL THEN
    RAISE EXCEPTION 'Memory admission requires an account' USING ERRCODE = '42501';
  END IF;

  -- The unique key arbitrates concurrent requests. A conflict with an uncommitted
  -- insert waits for its transaction to commit or roll back.
  INSERT INTO knowledge.memory_admission (user_id, operation_id, fingerprint, provenance_codes)
  VALUES (account, operation, request_fingerprint, codes)
  ON CONFLICT (user_id, operation_id) DO NOTHING;

  IF FOUND THEN
    INSERT INTO knowledge.memory_queue AS queued
      (user_id, operation_id, target_source, target_branch, note_id, expected_version, markdown)
    VALUES (account, operation, repository, branch, note, previous_version, reviewed_markdown)
    RETURNING queued.accepted_at INTO receipt_time;

    RETURN QUERY SELECT 'accepted'::TEXT, receipt_time;
    RETURN;
  END IF;

  -- A separate statement observes the queue row committed by the winning request.
  SELECT a.fingerprint, q.accepted_at INTO STRICT previous_fingerprint, receipt_time
  FROM knowledge.memory_admission AS a
  JOIN knowledge.memory_queue AS q USING (user_id, operation_id)
  WHERE a.user_id = account AND a.operation_id = operation;

  IF previous_fingerprint <> request_fingerprint THEN
    RETURN QUERY SELECT 'conflict'::TEXT, NULL::TIMESTAMPTZ;
  ELSE
    RETURN QUERY SELECT 'replayed'::TEXT, receipt_time;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION knowledge.admit_memory_write(TEXT, TEXT, TEXT[], TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT USAGE ON SCHEMA knowledge TO knowledge_memory_queue;
GRANT SELECT, INSERT ON knowledge.memory_admission, knowledge.memory_queue TO knowledge_memory_queue;
GRANT EXECUTE ON FUNCTION knowledge.admit_memory_write(TEXT, TEXT, TEXT[], TEXT, TEXT, TEXT, TEXT, TEXT)
  TO knowledge_memory_queue;
GRANT knowledge_memory_queue TO CURRENT_USER;

COMMIT;
