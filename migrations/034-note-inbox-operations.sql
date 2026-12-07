-- 034: Quick notes written by the platform (WP-262 F4 stage 2)
--
-- Decision record: DS-my-strategy inbox/WP-262/ARCHGATE-F4-stage2-notes-via-platform-2026-12-07.md
--
-- note_inbox      — the person's "my notes inbox" setting (source, path) and their
--                   standing consent to append notes there (enabled). One row per account.
-- note_operations — one row per logical note write: request fingerprint (never the text),
--                   the pinned target, the single-writer lease, the "sent" mark stamped
--                   before the GitHub write, and the outcome.
--
-- Unlike file_index_status (021, no RLS by DRR-f97-2) both tables are ENABLE + FORCE row
-- level security: the pilot's security condition 1b. The service reaches them only through
-- withUserContext() (src/rls.ts), which sets app.user_id for the transaction; a query
-- without that setting sees no rows.
--
-- The worker role (the role in the service's DATABASE_URL) must be named at apply time: it
-- gets exactly the rights it needs and must NOT bypass row level security, otherwise the
-- FORCE policies below would not protect anything. The migration stops if it does.
--
-- Apply: psql (unpooled Neon endpoint of the personal DB, as the table owner)
--          -v ON_ERROR_STOP=1 -v worker_role=<role in DATABASE_URL> -f migrations/034-note-inbox-operations.sql
-- Roll back: migrations/034-note-inbox-operations-down.sql

BEGIN;

SELECT set_config('notes_migration.worker_role', :'worker_role', true);

DO $$
DECLARE
  worker TEXT := current_setting('notes_migration.worker_role');
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = worker) THEN
    RAISE EXCEPTION 'worker role % does not exist', worker;
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = worker AND (rolbypassrls OR rolsuper)) THEN
    RAISE EXCEPTION 'worker role % bypasses row level security; notes tables would be unprotected', worker;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS knowledge.note_inbox (
  user_id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  path TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS knowledge.note_operations (
  user_id TEXT NOT NULL,
  marker_id CHAR(32) NOT NULL,
  fingerprint CHAR(64) NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('processing', 'done', 'failed', 'undone')),
  target_source TEXT NOT NULL,
  target_path TEXT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL,
  lease_token TEXT,
  lease_until TIMESTAMPTZ,
  sent_at TIMESTAMPTZ,
  block_hash CHAR(12),
  file_sha TEXT,
  url TEXT,
  failure TEXT,
  removed_after_write BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, marker_id)
);

CREATE INDEX IF NOT EXISTS note_operations_started_idx ON knowledge.note_operations (started_at);

ALTER TABLE knowledge.note_inbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge.note_inbox FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS note_inbox_owner ON knowledge.note_inbox;
CREATE POLICY note_inbox_owner ON knowledge.note_inbox
  FOR ALL
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

ALTER TABLE knowledge.note_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge.note_operations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS note_operations_owner ON knowledge.note_operations;
CREATE POLICY note_operations_owner ON knowledge.note_operations
  FOR ALL
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

COMMENT ON TABLE knowledge.note_operations IS
  'WP-262 F4: one row per quick-note write. Holds a fingerprint of the request, never the note text.';
COMMENT ON COLUMN knowledge.note_inbox.enabled IS
  'Standing consent to append notes (pilot decision 28.11.2026); false = revoked, writes and retries refused.';

-- Least privilege for the worker: no DELETE (rows are kept for the retry window and undo;
-- deletion belongs to the data-erasure procedure, WP-554).
GRANT USAGE ON SCHEMA knowledge TO :"worker_role";
GRANT SELECT, INSERT, UPDATE ON knowledge.note_inbox, knowledge.note_operations TO :"worker_role";

COMMIT;
