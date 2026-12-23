-- 041: Accepted versions of the conclusions in a person's memory notes (WP-589 F29, probe 4, second phase)
--
-- Contract: PACK-digital-platform DP.ARCH.015 §3 and §7 p.11 (a new conclusion stays out of the startup
-- section and of the accepted conclusions until the owner or a named reviewer accepts that exact version).
-- The pilot chose a separate table on 20.12.2026.
--
-- One row per acceptance request; accepted_at stays NULL until the second, confirming call:
--   note_id, file_sha, note_version — the exact file version; any edit gives another file_sha, so the
--                                     acceptance no longer applies; going back to the very same text
--                                     restores it (file_sha is compared, note_version is for the reader)
--   route                           — entry route of the confirming call, NULL when the gateway did not name it
-- The table holds no text, name, path or evidence address.
--
-- Protection: row level security as in 034, plus a row cannot be born accepted, and an accepted row cannot
-- be changed. The service role has no DELETE right; rows are erased only by the data-erasure procedure.
-- What the table does NOT prove: that a person, not the window's agent, made the confirming call.
--
-- Apply after 038 and BEFORE deploying the code that reads the table, as the service's database user:
--   psql "<personal DB, unpooled, service user>" -v ON_ERROR_STOP=1 -f migrations/041-memory-note-acceptances.sql
-- Probe on fictional data: scripts/check-memory-note-acceptances.sql
-- Roll back: migrations/041-memory-note-acceptances-down.sql

BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'knowledge_notes') THEN
    RAISE EXCEPTION 'role knowledge_notes is missing: apply migration 034 first';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS knowledge.memory_note_acceptances (
  user_id TEXT NOT NULL CHECK (user_id <> ''),
  marker_id CHAR(32) NOT NULL CHECK (marker_id ~ '^[0-9a-f]{32}$'),
  source TEXT NOT NULL CHECK (source <> ''),
  note_id TEXT NOT NULL CHECK (note_id ~ '^mem_[0-9A-HJKMNP-TV-Z]{26}$'),
  file_sha CHAR(40) NOT NULL CHECK (file_sha ~ '^[0-9a-f]{40}$'),
  note_version BIGINT NOT NULL CHECK (note_version > 0),
  requested_at TIMESTAMPTZ NOT NULL,
  accepted_at TIMESTAMPTZ,
  route TEXT CHECK (route IN ('window', 'bot', 'voice', 'siri')),
  PRIMARY KEY (user_id, marker_id),
  CONSTRAINT memory_note_acceptances_accept_after_request_check CHECK (accepted_at >= requested_at),
  CONSTRAINT memory_note_acceptances_route_after_accept_check CHECK (route IS NULL OR accepted_at IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS memory_note_acceptances_accepted_idx
  ON knowledge.memory_note_acceptances (user_id, source, file_sha) WHERE accepted_at IS NOT NULL;

ALTER TABLE knowledge.memory_note_acceptances ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge.memory_note_acceptances FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS memory_note_acceptances_read ON knowledge.memory_note_acceptances;
CREATE POLICY memory_note_acceptances_read ON knowledge.memory_note_acceptances
  FOR SELECT USING (user_id = current_setting('app.user_id', true));

DROP POLICY IF EXISTS memory_note_acceptances_request ON knowledge.memory_note_acceptances;
CREATE POLICY memory_note_acceptances_request ON knowledge.memory_note_acceptances
  FOR INSERT WITH CHECK (user_id = current_setting('app.user_id', true) AND accepted_at IS NULL);

DROP POLICY IF EXISTS memory_note_acceptances_accept ON knowledge.memory_note_acceptances;
CREATE POLICY memory_note_acceptances_accept ON knowledge.memory_note_acceptances
  FOR UPDATE
  USING (user_id = current_setting('app.user_id', true) AND accepted_at IS NULL)
  WITH CHECK (user_id = current_setting('app.user_id', true) AND accepted_at IS NOT NULL);

-- For the data-erasure procedure, which runs as the table owner: without a policy its DELETE would
-- silently match no rows. The notes role gets no DELETE right below, so the service cannot use it.
DROP POLICY IF EXISTS memory_note_acceptances_erase ON knowledge.memory_note_acceptances;
CREATE POLICY memory_note_acceptances_erase ON knowledge.memory_note_acceptances
  FOR DELETE USING (user_id = current_setting('app.user_id', true));

COMMENT ON TABLE knowledge.memory_note_acceptances IS
  'WP-589 F29: which exact version of a memory note conclusion its owner accepted for reuse. Never holds note text.';

GRANT SELECT, INSERT ON knowledge.memory_note_acceptances TO knowledge_notes;
GRANT UPDATE (accepted_at, route) ON knowledge.memory_note_acceptances TO knowledge_notes;

COMMIT;
