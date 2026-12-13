-- 036: Destinations a person enabled for writes from file-less windows (WP-589 D18 stage 2, decision D19)
--
-- Decision record: DS-my-strategy inbox/WP-589/Ф29/DRR-Д19-приём-записей.md
-- Wiring design:   DS-my-strategy inbox/WP-589/Ф29/Д18-этап2-проект-подключения.md
--
-- intake_destinations          — one row per enabled (or switched-off) destination: kind, source, path.
--                                First slice kinds: inbox (one file), wp_inbox (one work product inbox per
--                                row), memory_note (notes/ of the memory repository; path is '').
-- intake_destination_revisions — one counter per person, raised by every change of the list; a write
--                                records the revision it was admitted under.
--
-- The quick-notes consent (034 note_inbox) is copied in as an "inbox" destination. note_inbox stays
-- untouched for rollback until the old notes path is retired.
--
-- Same protection as 034: ENABLE + FORCE row level security on app.user_id, reached only through
-- withUserContext() and the narrow knowledge_notes role (created by 034), no DELETE right: a person
-- switches a destination off (enabled = false), rows are erased only by the data-erasure procedure.
--
-- Apply after 034, as the service's database user:
--   psql "<personal DB, unpooled, service user>" -v ON_ERROR_STOP=1 -f migrations/036-intake-destinations.sql
-- Roll back: migrations/036-intake-destinations-down.sql

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'knowledge_notes') THEN
    RAISE EXCEPTION 'role knowledge_notes is missing: apply migration 034 first';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS knowledge.intake_destinations (
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('inbox', 'wp_inbox', 'memory_note')),
  source TEXT NOT NULL CHECK (source <> ''),
  path TEXT NOT NULL,
  enabled BOOLEAN NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, kind, source, path),
  CONSTRAINT intake_destinations_path_shape CHECK (
    (kind = 'memory_note' AND path = '') OR
    (kind = 'wp_inbox' AND path ~ '^inbox/WP-[1-9][0-9]{0,5}/INBOX\.md$') OR
    (kind = 'inbox' AND path <> '' AND path !~ '(^|/)\.' AND path !~ '^/' AND path !~ '(^|/)\.\.(/|$)')
  )
);

CREATE TABLE IF NOT EXISTS knowledge.intake_destination_revisions (
  user_id TEXT PRIMARY KEY,
  revision BIGINT NOT NULL CHECK (revision > 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Copy the quick-notes consent; a person without note_inbox starts with an empty list.
INSERT INTO knowledge.intake_destinations (user_id, kind, source, path, enabled, updated_at)
SELECT user_id, 'inbox', source, path, enabled, updated_at FROM knowledge.note_inbox
ON CONFLICT (user_id, kind, source, path) DO NOTHING;
INSERT INTO knowledge.intake_destination_revisions (user_id, revision)
SELECT DISTINCT user_id, 1 FROM knowledge.intake_destinations
ON CONFLICT (user_id) DO NOTHING;

ALTER TABLE knowledge.intake_destinations ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge.intake_destinations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS intake_destinations_owner ON knowledge.intake_destinations;
CREATE POLICY intake_destinations_owner ON knowledge.intake_destinations
  FOR ALL
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

ALTER TABLE knowledge.intake_destination_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge.intake_destination_revisions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS intake_destination_revisions_owner ON knowledge.intake_destination_revisions;
CREATE POLICY intake_destination_revisions_owner ON knowledge.intake_destination_revisions
  FOR ALL
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

COMMENT ON TABLE knowledge.intake_destinations IS
  'WP-589 D19: destinations a person enabled for writes from file-less windows; switched off by enabled = false.';
COMMENT ON TABLE knowledge.intake_destination_revisions IS
  'WP-589 D19: one counter per person, raised by every change of intake_destinations.';

GRANT SELECT, INSERT, UPDATE ON knowledge.intake_destinations, knowledge.intake_destination_revisions TO knowledge_notes;

COMMIT;
