-- Fixture for src/layers/disconnect-source.pg.test.ts (WP-589 F31): the tables disconnectSource
-- touches in one transaction (user_sources, documents, file_index_status, reindex_jobs, and for team
-- sources github_team_reindex_subscriptions). Shared by disconnect-source.pg.test.ts and
-- team-disconnect-source.pg.test.ts: both test the same function.
--
-- Provenance (copy, not a source of truth): the same shapes as purge-source-schema.sql (user_sources
-- is migration 004 plus 009, 022 and 030; reindex_jobs 009; file_index_status 021; documents the
-- historical schema.sql plus 004 and 008). Kept separate on purpose so the two suites do not break
-- each other. Deviation: `vector` is a text-backed DOMAIN, pgvector is not assumed. If the production
-- schema changes, re-copy.
-- Re-runnable: drop what a previous run created (tables first, then the domain they use).
DROP SCHEMA IF EXISTS knowledge CASCADE;
DROP DOMAIN IF EXISTS vector;
CREATE DOMAIN vector AS text;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE SCHEMA knowledge;

CREATE TABLE knowledge.documents (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT,
  filename TEXT NOT NULL,
  content TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT '',
  source_type TEXT NOT NULL DEFAULT '',
  hash VARCHAR(16) NOT NULL DEFAULT '',
  embedding vector,
  parent_id BIGINT REFERENCES knowledge.documents(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (user_id, filename, source)
);

CREATE TABLE knowledge.user_sources (
  id SERIAL PRIMARY KEY,
  user_id TEXT NOT NULL,
  source TEXT NOT NULL,
  github_owner TEXT NOT NULL,
  github_repo TEXT NOT NULL,
  path_prefix TEXT NOT NULL DEFAULT '',
  source_type TEXT NOT NULL DEFAULT 'ds',
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  auto_reindex_enabled BOOLEAN NOT NULL DEFAULT true,
  github_repository_id BIGINT,
  index_state TEXT NOT NULL DEFAULT 'ready' CHECK (index_state IN ('ready', 'reindexing', 'failed')),
  index_generation INTEGER NOT NULL DEFAULT 1,
  github_user_binding_id BIGINT,
  UNIQUE (user_id, source)
);

CREATE TABLE knowledge.file_index_status (
  user_id TEXT NOT NULL,
  source TEXT NOT NULL,
  filename TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('indexed', 'error')),
  indexed_at TIMESTAMPTZ,
  last_index_error TEXT,
  content_hash VARCHAR(16),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, source, filename)
);

CREATE TABLE knowledge.reindex_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id TEXT NOT NULL,
  source TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'running', 'succeeded', 'failed', 'cancelled')),
  processed INT NOT NULL DEFAULT 0,
  skipped INT NOT NULL DEFAULT 0,
  deleted INT NOT NULL DEFAULT 0,
  total INT,
  errors JSONB NOT NULL DEFAULT '[]'::jsonb,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ
);

-- Team sources (WP-589 F31, team-disconnect-source.pg.test.ts): the push fan-out map that a team
-- disconnect switches off. Migration 030. The production code names this table with a fixed
-- `knowledge.` schema, so the fixture must create it there.
CREATE TABLE knowledge.github_team_reindex_subscriptions (
  user_id TEXT NOT NULL,
  repository_id BIGINT NOT NULL,
  installation_id BIGINT NOT NULL,
  source TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT false,
  PRIMARY KEY (user_id, repository_id)
);
