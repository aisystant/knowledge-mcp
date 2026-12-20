-- Target: knowledge database, public.knowledge_chunk (platform rows only, account_id IS NULL).
-- WP-581 F40: the platform vector search walks the shared idx_kc_embedding_hnsw, which also holds
-- every account-owned chunk (2552 MB on 30.10.2026, while the 25 825 FPF rows, over half of the
-- platform rows, need 187 MB). Account rows are read and then dropped by `account_id IS NULL`. After
-- an idle period the pages come from storage and the scan exceeds VECTOR_STATEMENT_TIMEOUT_MS: on
-- 20.12.2026 2-4 of 9 acceptance questions were answered. An index over platform rows alone never
-- visits account rows and is several times smaller, so it is expected to warm up much faster.
-- That expectation is NOT measured on real data yet: measure on a branch first (see below).
--
-- Security review (AR.112, manual): the table also holds account-owned rows. This index covers only
-- rows with account_id IS NULL, so no per-account embedding is indexed; the DO block below fails
-- the migration if the stored predicate differs. The block reads only catalog views.
-- The automated detector flags any statement on this table for manual review by design.
--
-- Run on a dedicated connection with psql -v ON_ERROR_STOP=1 -f <this-file>.
-- Run OUTSIDE a transaction: no BEGIN, psql --single-transaction, or wrapping
-- migration runner (CREATE INDEX CONCURRENTLY cannot run inside one).
--
-- BEFORE running on production:
--  1. Compare the operator class and WITH options with the existing index:
--       SELECT indexdef FROM pg_indexes WHERE indexname = 'idx_kc_embedding_hnsw';
--  2. On a database branch, run scripts/measure-common-embedding-index.ts before and after this
--     file, each time after a compute restart. Apply to production only if the plan names
--     idx_kc_common_embedding_hnsw and the cold run has no timeouts.
--  3. Keep away from the nightly reindex: a long transaction there can trip lock_timeout and leave
--     an INVALID index. Every reindexed platform row now rewrites this index too, so compare the
--     duration of the next nightly reindex with the previous one. Account rows are not affected.
--
-- The predicate text compared below was checked on PostgreSQL 17.6 with pgvector 0.8.0.
--
-- Same-name index deliberately fails, including an INVALID prior build: inspect
-- definition/indisvalid/indisready for the name before retrying; never blindly rerun.
--
-- Rollback (OUTSIDE a transaction): DROP INDEX CONCURRENTLY public.idx_kc_common_embedding_hnsw;
-- The shared idx_kc_embedding_hnsw and idx_kc_fpf_embedding_hnsw stay untouched.

SET lock_timeout = '3s';
SET statement_timeout = '30min';

CREATE INDEX CONCURRENTLY idx_kc_common_embedding_hnsw
  ON public.knowledge_chunk USING hnsw (embedding vector_cosine_ops)
  WHERE account_id IS NULL AND embedding IS NOT NULL;

-- A failed CONCURRENTLY build leaves an INVALID index and psql would still exit 0: check it.
DO $verify_common$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_am am ON am.oid = c.relam
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
    JOIN pg_opclass op ON op.oid = i.indclass[0]
    WHERE i.indexrelid = to_regclass('public.idx_kc_common_embedding_hnsw')
      AND i.indrelid = 'public.knowledge_chunk'::regclass
      AND i.indisvalid AND i.indisready
      AND i.indexprs IS NULL AND i.indnkeyatts = 1 AND i.indnatts = 1
      AND am.amname = 'hnsw' AND a.attname = 'embedding'
      AND op.opcname = 'vector_cosine_ops'
      AND pg_get_expr(i.indpred, i.indrelid) = '((account_id IS NULL) AND (embedding IS NOT NULL))'
  ) THEN
    RAISE EXCEPTION 'common embedding index is missing, invalid, not ready, or has the wrong definition; inspect before retrying';
  END IF;
END;
$verify_common$;

RESET statement_timeout;
RESET lock_timeout;
