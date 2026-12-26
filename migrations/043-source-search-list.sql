-- WP-589 F31 slice 2, part 3 (DP.ARCH.015 §3.4): the person's search list.
--
-- Choosing repositories while installing the GitHub app gives technical access, not consent to
-- search. A source created by the GitHub connection service stays out of indexing and out of every
-- read until the person puts it on this list. The list belongs to the person, not to the technical
-- connection row: it survives disconnect, purge and a GitHub revoke, and is deleted only at the
-- person's request (part 4 adds that tool).
--
--   state 'listed'          explicit act of the person (today: connect_source / connect_team_source;
--                           part 4: the gateway list tool). Always bound to the immutable GitHub
--                           repository id; never matched by name.
--   state 'legacy_pending'  connection made before the list existed. Searchable until
--                           confirmation_due_at (NULL: no date set yet, part 4 sets it); after the
--                           date without an answer, search and new indexing stop, the copy is kept.
--                           Matched by repository id when the row had one, otherwise by name
--                           (the GitHub service renames id-less rows together with the source).
--
-- Apply before deploying the code that reads the table: until then every read and every rebuild
-- of personal sources fails (the table does not exist).
BEGIN;

CREATE TABLE IF NOT EXISTS knowledge.source_search_list (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT NOT NULL,
  github_repository_id BIGINT,
  source TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('listed', 'legacy_pending')),
  listed_at TIMESTAMPTZ,
  confirmation_due_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT source_search_list_listed_has_repository
    CHECK (state <> 'listed' OR github_repository_id IS NOT NULL),
  CONSTRAINT source_search_list_listed_at_matches_state
    CHECK ((state = 'listed') = (listed_at IS NOT NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS source_search_list_user_repository
  ON knowledge.source_search_list (user_id, github_repository_id)
  WHERE github_repository_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS source_search_list_user_source_without_repository
  ON knowledge.source_search_list (user_id, source)
  WHERE github_repository_id IS NULL;

ALTER TABLE knowledge.source_search_list ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge.source_search_list FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS source_search_list_owner ON knowledge.source_search_list;
CREATE POLICY source_search_list_owner ON knowledge.source_search_list
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

-- Connections that exist now: live ones and suspended ones (the copy is kept on suspend, pilot's
-- decision 24.12; a suspend during a rebuild leaves index_state 'reindexing'). Revoked or
-- disconnected rows ('failed', copy deleted) and the platform template fork get nothing.
INSERT INTO knowledge.source_search_list (user_id, github_repository_id, source, state)
SELECT user_id, github_repository_id, source, 'legacy_pending'
FROM knowledge.user_sources
WHERE source_type IS DISTINCT FROM 'platform'
  AND (active = true OR index_state IN ('ready', 'reindexing'))
ON CONFLICT DO NOTHING;

COMMIT;
